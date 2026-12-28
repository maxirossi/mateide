# Contrato compartido

`src/autonomous/shared-contract.ts`. Sale del diseño del Architect antes de escribir archivos: rutas y métodos, pedidos y respuestas, tablas, ids del DOM, módulos Python, scripts y punto de entrada. Cada especialista recibe solo su parte.

Verificado sin modelo: cada ruta y método responde; cada `fetch` usa una ruta del contrato; las listas traen los campos declarados; la página tiene los ids declarados; los imports existen.

## No cubierto

- Los esquemas de pedido y los campos de la base no se comparan con el código.
- Los agentes no pueden proponer cambios al contrato. La única versión nueva es por ids que la página debe agregar, con su tarea correctiva.
- Un `fetch` con la dirección o el método en variables no se analiza.
