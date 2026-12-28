# Migración 9 y cómo comprobarla

Agrega `request_key` y `plan_task_id`, resultados de invocación, retención, contratos de validación, referencias de
contenidos y la columna `retention`. Reemplaza los triggers de borrado por unos que permiten purgar lo que nadie usa.

Cada paso es una transacción. Probada desde las versiones 1 a 8, con un fallo inyectado y restaurando el respaldo,
todo en bases temporales.

## Ensayo sobre una copia de tu base (no la modifica)
```sh
node scripts/check-migration.mjs ~/.config/MateIDE/autonomous/ai.sqlite
```
Abre el original en solo lectura, hace una copia consistente con `VACUUM INTO`, la migra y compara filas, integridad y
referencias. Con `--keep` conserva la copia. **No lo ejecuté sobre tu base.**

## Restaurar
Con MateIDE cerrado:
```sh
cd ~/.config/MateIDE/autonomous
mv ai.sqlite ai.sqlite.failed; rm -f ai.sqlite-wal ai.sqlite-shm
cp ai.sqlite.pre-migration ai.sqlite
```
Si hay `ai.sqlite.pre-migration-vN`, el de menor `N` es el más antiguo. Todo lo posterior al respaldo se pierde.
