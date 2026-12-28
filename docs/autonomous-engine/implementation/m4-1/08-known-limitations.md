# Limitaciones conocidas

1. Nada está conectado al motor ni a la UI.
2. Sin HTTP en el sandbox: MateNotes no puede correr sus tests de servidor ahí.
3. Sin ejecución de tests Node en el sandbox.
4. `VERIFIED` acepta evidencia más débil que la del diseño.
5. La clasificación de archivos es heurística.
6. La estimación de ahorro de tokens sigue sin medir.
7. Migración no probada sobre la base real; volver a una versión anterior requiere el respaldo.
8. Si hay una app MateIDE abierta desde antes, sigue con el código anterior hasta reiniciarla.
