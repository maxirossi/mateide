// CPU thermal protection. Reads what Linux already exposes and only decides; it changes no system setting.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ThermalPolicy {
  warn: number;
  throttle: number;
  pause: number;
  stop: number;
  /** A level is left only this many degrees below where it started. */
  hysteresis: number;
}
/** At `stop` the run is cut: every process MateIDE started for it is killed. */
export const DEFAULT_THERMAL: ThermalPolicy = { warn: 78, throttle: 83, pause: 87, stop: 90, hysteresis: 5 };

export const LEVELS = ["normal", "warn", "throttle", "pause", "stop"] as const;
export type ThermalLevel = (typeof LEVELS)[number];

export interface CpuSensor {
  label: string;
  /** Degrees Celsius, or null when it cannot be read. */
  read(): number | null;
}

const text = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
};
const entries = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};
const degrees = (path: string) => () => {
  const value = Number(text(path) ?? NaN) / 1000;
  return Number.isFinite(value) && value > 0 && value < 150 ? value : null;
};

/** The CPU's own sensor. Board, disk and GPU readings are never taken for it. */
export function findCpuSensor(hwmon = "/sys/class/hwmon", zones = "/sys/class/thermal"): CpuSensor | null {
  const drivers: [string, RegExp][] = [["k10temp", /^(Tctl|Tdie)$/], ["zenpower", /^(Tctl|Tdie)$/], ["coretemp", /^Package id \d+$/]];
  for (const [driver, wanted] of drivers) {
    for (const dir of entries(hwmon).map((d) => join(hwmon, d))) {
      if (text(join(dir, "name")) !== driver) continue;
      const inputs = entries(dir).filter((f) => /^temp\d+_input$/.test(f));
      const file = inputs.find((f) => wanted.test(text(join(dir, f.replace("_input", "_label"))) ?? "")) ?? inputs[0];
      if (file) return { label: `${driver} ${text(join(dir, file.replace("_input", "_label"))) ?? file}`, read: degrees(join(dir, file)) };
    }
  }
  const zone = entries(zones).map((d) => join(zones, d)).find((d) => text(join(d, "type")) === "x86_pkg_temp");
  return zone ? { label: "x86_pkg_temp", read: degrees(join(zone, "temp")) } : null;
}

/** Temperature to level, with hysteresis. A critical stop stays until a person starts over. */
export class ThermalGovernor {
  level: ThermalLevel = "normal";
  policy: ThermalPolicy;
  constructor(policy: ThermalPolicy = DEFAULT_THERMAL) {
    this.policy = policy;
  }

  /** An unreadable sensor counts as critical: running blind is not an option. */
  update(temperature: number | null): ThermalLevel {
    if (this.level === "stop") return this.level;
    if (temperature === null) return (this.level = "stop");
    const at = (l: ThermalLevel) => (l === "normal" ? -Infinity : this.policy[l as "warn"]);
    const rising = [...LEVELS].reverse().find((l) => temperature >= at(l))!;
    let level = this.level as ThermalLevel;
    if (LEVELS.indexOf(rising) >= LEVELS.indexOf(level)) level = rising;
    else while (level !== "normal" && temperature < at(level) - this.policy.hysteresis) level = LEVELS[LEVELS.indexOf(level) - 1];
    return (this.level = level);
  }
}

export interface ThermalReading {
  temperature: number | null;
  level: ThermalLevel;
  /** True when this reading belongs in the record (every `recordMs`, and on every change of level). */
  record: boolean;
}

export interface ThermalOptions {
  policy?: ThermalPolicy;
  /** How often the sensor is read; protection cannot wait for the next record. */
  pollMs?: number;
  recordMs?: number;
  /** A pause that does not cool down in this time becomes a stop. */
  maxCooldownMs?: number;
}

export class ThermalMonitor {
  sensor: CpuSensor;
  governor: ThermalGovernor;
  pollMs: number;
  recordMs: number;
  maxCooldownMs: number;
  private recorded = 0;

  constructor(sensor: CpuSensor, options: ThermalOptions = {}) {
    this.sensor = sensor;
    this.governor = new ThermalGovernor(options.policy);
    this.pollMs = options.pollMs ?? 1000;
    this.recordMs = options.recordMs ?? 10_000;
    this.maxCooldownMs = options.maxCooldownMs ?? 15 * 60_000;
  }

  sample(): ThermalReading {
    const before = this.governor.level;
    const temperature = this.sensor.read();
    const level = this.governor.update(temperature);
    const record = level !== before || Date.now() - this.recorded >= this.recordMs;
    if (record) this.recorded = Date.now();
    return { temperature, level, record };
  }

  /** Samples until the returned function is called. */
  watch(on: (reading: ThermalReading) => void): () => void {
    const timer = setInterval(() => on(this.sample()), this.pollMs);
    return () => clearInterval(timer);
  }
}

/** Null when this machine exposes no CPU sensor. */
export function systemThermal(options: ThermalOptions = {}): ThermalMonitor | null {
  const sensor = findCpuSensor();
  return sensor && new ThermalMonitor(sensor, options);
}
