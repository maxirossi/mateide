# 12 · UI/UX

**[P]** salvo lo marcado **[V]**.

## Hoy **[V]**

Barra lateral con secciones (`src/renderer/App.tsx:48-70`), entre ellas Asistente, Agentes, Live Tasks y Gasto de tokens; panel de terminal; barra de estado (`StatusBar.tsx`); diálogos (`Dialog.tsx`); temas `system`, `dark`, `light`, `matrix`; idiomas es y en.

## Dónde va cada cosa

| Elemento | Ubicación |
|---|---|
| AI Providers Settings y Ollama Settings | Sección nueva "IA local", pestaña Conexión |
| Local Models Manager y Download Manager | "IA local", pestaña Modelos; las descargas siguen al cambiar de sección |
| Hardware Monitor | "IA local", pestaña Equipo |
| Chat local y Model Selector | Sección Asistente, con selector Claude / Ollama |
| Agent Provider Selector | Sección Agentes, en cada agente |
| Token Usage Dashboard | Sección "Gasto de tokens", con filtro por proveedor |
| Conexión, modelo activo, tokens/s | `StatusBar`, solo si se usó IA local |
| Indicador de contexto | Encabezado de la conversación |

Una sola sección nueva; el resto reutiliza pantallas. El estado nunca se comunica solo por color. Cada conversación muestra **Local** o **Remoto**.

## Flujos

1. **Sin Ollama.** "IA local" explica qué es, ofrece "Abrir descarga oficial", "Volver a detectar" y "Configurar endpoint". El resto de MateIDE no cambia ni muestra avisos.
2. **Sin modelos.** Lista corta del catálogo ordenada por compatibilidad, con tamaño y licencia.
3. **Primer modelo.** Confirmar (tamaño, disco libre) → progreso con porcentaje, velocidad, ETA y Cancelar → "Probar en el chat".
4. **Primera conversación.** Asistente → Ollama → modelo → escribir. La primera respuesta muestra "Cargando el modelo…".
5. **Agente local.** Agentes → agente → "Ejecutar con: Modelo local" → modelo (solo con `tools` si usa herramientas) → límites → guardar.
6. **Claude ↔ Ollama.** Cambiar de proveedor crea una conversación nueva. "Continuar con Claude" muestra exactamente qué se enviará y pide confirmación.
7. **Agentes de distintos proveedores.** Plan visible con un proveedor por tarea; cada paso que envía contexto a un proveedor remoto está marcado y se aprueba.
8. **Falta de memoria.** Mensaje con lo estimado y lo disponible, y acciones: reducir contexto, liberar modelos, elegir uno menor.
9. **Modelo incompatible.** Explicar qué capacidad falta y ofrecer solo chat u otro modelo.
10. **Se pierde Ollama.** El parcial se conserva marcado como incompleto; indicador "Sin conexión"; reintento manual y sondeo con espera creciente. Nunca se pasa a otro proveedor.

```mermaid
flowchart LR
  A[IA local] --> B{Ollama}
  B -->|no| C[Instalar, guiado]
  B -->|sin modelos| D[Elegir y descargar]
  B -->|listo| E[Chat en Asistente]
  C --> D --> E
```
