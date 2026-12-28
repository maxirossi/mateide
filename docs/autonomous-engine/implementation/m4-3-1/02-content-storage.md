# Contenidos, redacción y retención

`ai_contents.hash` es el SHA-256 de lo **enviado**; `stored_hash` el de lo **guardado**; `redacted` dice si difieren.
El contenido vive en `ai_blobs`, el mismo almacén de los checkpoints, así que se deduplica entre ambos.

**Redacción**, antes de tocar disco:
- campos cuyo nombre termina en password, secret, apiKey, authorization, cookie, credential o token;
- en `env`/`environment` se conservan los nombres y se borran los valores;
- patrones de `decisions/redact.ts` en cualquier texto (claves privadas, JWT, tokens conocidos, datos bancarios).

Es una heurística, no una garantía. El proveedor recibe el texto original.

**Aviso sobre el hash de lo enviado:** si hubo redacción, ese SHA-256 se calculó con el secreto dentro. Quien tenga
la base y conozca el resto del texto podría probar valores de un secreto débil.

**Tamaño:** más de 4 MiB no se guarda; queda el hash y una nota.

**Retención:** indefinida. Los contenidos no se modifican ni se borran (triggers). Borrar una ejecución elimina sus
registros pero **no** sus contenidos. No hay purga; está pendiente.
