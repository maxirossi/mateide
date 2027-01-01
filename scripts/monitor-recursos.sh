#!/usr/bin/env bash
# Muestra CPU, RAM y los procesos que más consumen, y lo registra en un txt.
#
#   scripts/monitor-recursos.sh              cada 5 s hasta Ctrl+C
#   scripts/monitor-recursos.sh -i 2         cada 2 s
#   scripts/monitor-recursos.sh -1           una sola muestra
#   scripts/monitor-recursos.sh -o otro.txt  otro archivo de registro
export LC_ALL=C

INTERVALO=5
UNA_VEZ=0
LOG="$HOME/monitor-recursos.txt"
TOP_N=10
MAX_BYTES=$((50 * 1024 * 1024))   # al superarlo, se rota a <log>.1

uso() { sed -n '2,7s/^# \{0,1\}//p' "$0"; }

while getopts "i:o:n:1h" opt; do
  case $opt in
    i) INTERVALO=$OPTARG ;;
    o) LOG=$OPTARG ;;
    n) TOP_N=$OPTARG ;;
    1) UNA_VEZ=1 ;;
    h) uso; exit 0 ;;
    *) uso; exit 1 ;;
  esac
done
[[ $INTERVALO =~ ^[1-9][0-9]*$ && $TOP_N =~ ^[1-9][0-9]*$ ]] || { uso; exit 1; }

# "some avg10" de /proc/pressure: % de los últimos 10 s con tareas esperando ese recurso
presion() { awk -v t="$2" '$1==t { split($2,a,"="); print a[2] }' "/proc/pressure/$1" 2>/dev/null; }

temperatura() {
  cat /sys/class/hwmon/hwmon*/temp*_input 2>/dev/null |
    awk '$1>m { m=$1 } END { if (m) printf "%.0f C", m/1000; else print "s/d" }'
}

muestra() {
  local top_out
  # Dos iteraciones: la segunda mide el consumo actual, no el promedio desde que arrancó.
  # HOME falso para que un toprc personalizado no cambie las columnas.
  top_out=$(HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent top -b -n 2 -d 1 -w 200)

  echo "================ $(date '+%F %T') ================"
  echo "Carga (1/5/15 min): $(cut -d' ' -f1-3 /proc/loadavg)   núcleos: $(nproc)"
  awk '/^%Cpu/ { l=$0 } END { print l }' <<<"$top_out"
  awk '
    { v[$1]=$2/1048576 }
    END {
      printf "RAM : total %.1f GB | disponible %.1f GB (%.0f%%) | compartida %.1f GB\n",
        v["MemTotal:"], v["MemAvailable:"], 100*v["MemAvailable:"]/v["MemTotal:"], v["Shmem:"]
      printf "SWAP: usado %.1f de %.1f GB\n", v["SwapTotal:"]-v["SwapFree:"], v["SwapTotal:"]
    }' /proc/meminfo
  echo "Presión (some avg10): cpu $(presion cpu some)% | memoria $(presion memory some)% | disco $(presion io some)%"
  echo "Temperatura máxima: $(temperatura)"

  echo
  echo "-- Top $TOP_N por CPU (100% = un núcleo) --"
  awk -v n="$TOP_N" '
    $1=="PID" { bloque++; next }
    bloque==2 && NF && c<n {
      nombre=$12; for (i=13; i<=NF; i++) nombre=nombre" "$i
      printf "%7s  %6s%% CPU  %5s%% RAM  %s  %s\n", $1, $9, $10, $8, nombre; c++
    }' <<<"$top_out"

  echo
  echo "-- Top $TOP_N por RAM (proceso individual) --"
  ps -eo pid=,rss=,args= --sort=-rss | head -n "$TOP_N" |
    awk '{ pid=$1; mb=$2/1024; $1=$2=""; sub(/^ +/,"")
           printf "%7s  %8.0f MB  %.120s\n", pid, mb, $0 }'

  echo
  echo "-- RAM sumada por programa (aproximada: cuenta repetida la memoria compartida) --"
  ps -eo rss=,comm= |
    awk '{ kb=$1; $1=""; sub(/^ +/,""); s[$0]+=kb; c[$0]++ }
         END { for (p in s) printf "%.0f\t%d\t%s\n", s[p]/1024, c[p], p }' |
    sort -rn | head -n "$TOP_N" |
    awk -F'\t' '{ printf "%8d MB  %3d proc  %s\n", $1, $2, $3 }'

  # Estado D = esperando disco/kernel sin poder interrumpirse; típico en congelamientos
  local trabados
  trabados=$(ps -eo state=,pid=,wchan:32=,comm= | awk '$1=="D"')
  if [[ -n $trabados ]]; then
    echo
    echo "-- Procesos trabados en estado D (pid, función del kernel, nombre) --"
    echo "$trabados"
  fi

  if command -v docker >/dev/null; then
    local contenedores
    contenedores=$(timeout 5 docker stats --no-stream \
      --format '{{.Name}}  CPU {{.CPUPerc}}  RAM {{.MemUsage}}' 2>/dev/null)
    if [[ -n $contenedores ]]; then
      echo
      echo "-- Contenedores Docker --"
      echo "$contenedores"
    fi
  fi
  echo
}

[[ $UNA_VEZ == 0 ]] && echo "Registrando en $LOG cada $INTERVALO s (Ctrl+C para salir)"
trap 'echo; echo "Registro guardado en $LOG"; exit 0' INT TERM

anterior=0
while true; do
  inicio=$(date +%s)
  salida=$(muestra)
  # Un hueco largo entre muestras indica que el equipo se frenó (o estuvo suspendido)
  if (( anterior && inicio - anterior > INTERVALO * 2 + 10 )); then
    salida="!!!!!!!! HUECO: $((inicio - anterior)) s sin registrar (congelamiento o suspensión) !!!!!!!!
$salida"
  fi
  anterior=$inicio

  (( UNA_VEZ )) || clear
  echo "$salida"

  if [[ -f $LOG ]] && (( $(stat -c %s "$LOG") > MAX_BYTES )); then
    mv -f "$LOG" "$LOG.1"
  fi
  echo "$salida" >>"$LOG" || { echo "No se pudo escribir en $LOG" >&2; exit 1; }
  sync "$LOG"   # que la última muestra sobreviva a un reinicio forzado

  (( UNA_VEZ )) && break
  sleep "$INTERVALO"
done
