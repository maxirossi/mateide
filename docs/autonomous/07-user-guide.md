# Guía de uso

## Requisitos

Linux x86_64 con Landlock ABI 6 o superior (kernel 6.12+), `/usr/bin/python3` y Ollama en `127.0.0.1:11434` con un modelo local.

## Activar

En desarrollo:

```sh
npm run dev:autonomous
```

En una app instalada, agregar a `settings.json` (carpeta de datos `MateIDE`) con la app cerrada:

```json
{ "ai": { "autonomousMode": { "enabled": true } } }
```

Está apagado por defecto; apagado no contacta a Ollama ni crea archivos.

## Usar

1. Entrar a **Autonomous Mode** en el menú (no hace falta abrir un repo).
2. Comprobar que Ollama y el aislamiento aparezcan en verde.
3. Escribir el requerimiento (Python con librería estándar).
4. Elegir una carpeta vacía y el modelo.
5. **Iniciar** y responder los permisos.
6. Seguir agentes, tareas y actividad. Se puede pausar, reanudar o cancelar.
7. **Abrir el proyecto** muestra la carpeta generada.

Usá `llama3:latest` (8B): en las pruebas, `llama3.2` (3B) no completó ninguna ejecución. En CPU una ejecución tarda varios minutos y puede fallar; el informe dice por qué. "Completada" significa que pasaron los tests de QA: revisá que la entrada de línea de comandos y el README hagan lo que pediste. Revisá el código generado antes de usarlo fuera de la app: ahí ya no está aislado.
