# Decisiones técnicas

1. **Calcular el registro sobre el mismo objeto que se envía**, para que no puedan divergir.
2. **Reutilizar `ai_blobs`** en lugar de otro almacén.
3. **Estados como eventos**, para que una rama discrepe sin escribir sobre el padre.
4. **Marcas en el checkpoint por trigger** (lista de ids), no por `rowid` ni hora.
5. **No conectar el motor anterior** (`engine.ask`): no tiene revisiones ni invocaciones del ledger, y duplicaría el
   registro que hará el executor. Costo: lo que se ejecute hasta M4.3.2 no tiene procedencia.
6. **Subir el smoke solo por palabras explícitas** del requisito. Puede equivocarse en ambos sentidos: una negación
   ("no hace falta E2E") lo sube y bloquea; un pedido dicho de otra forma no lo sube.
