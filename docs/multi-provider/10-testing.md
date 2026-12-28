# Pruebas

- `npm test` (incluye `test:providers`, 10 casos con CLI simulado, motor y sandbox reales).
- `node scripts/screenshots-providers.mjs` (tras `npm run build`): recorre asistente y ajustes en la app Electron con
  datos temporales. Las capturas "simulated" usan el CLI falso. Salida: `artifacts/screenshots/multi-provider/`.

Sin verificar: inferencia real con cualquiera de los dos proveedores, diálogo nativo de autorización (no se puede
accionar desde el recorrido), paquete instalable (`npm run smoke`).
