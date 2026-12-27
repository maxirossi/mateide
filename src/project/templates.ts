// Local boilerplate catalog. Generic starting points only: nothing here solves a particular task.
// Only {{name}} and {{description}} are substituted, and {{description}} only appears in Markdown.

export interface Template {
  id: string;
  name: string;
  description: string;
  files: Record<string, string>;
}

const editorconfig = `root = true

[*]
charset = utf-8
end_of_line = lf
insert_final_newline = true
indent_style = space
indent_size = 2

[*.py]
indent_size = 4
`;

const pythonIgnore = `__pycache__/
*.py[cod]
.venv/
*.sqlite
.env
`;

const readme = (run: string) => `# {{name}}

{{description}}

## Run

\`\`\`sh
${run}
\`\`\`
`;

const smokeTest = `import unittest

import main


class SmokeTest(unittest.TestCase):
    def test_main_is_callable(self):
        self.assertTrue(callable(main.main))


if __name__ == "__main__":
    unittest.main()
`;

const python = (main: string, run = "python3 src/main.py", tests = "PYTHONPATH=src python3 -m unittest discover -s tests"): Record<string, string> => ({
  ".editorconfig": editorconfig,
  ".gitignore": pythonIgnore,
  "README.md": `${readme(run)}
## Test

\`\`\`sh
${tests}
\`\`\`
`,
  "src/main.py": main,
  "tests/__init__.py": "",
  "tests/test_main.py": smokeTest,
});

export const TEMPLATES: readonly Template[] = [
  { id: "empty", name: "Empty Project", description: "README, .gitignore and .editorconfig.", files: { ".editorconfig": editorconfig, ".gitignore": ".env\n", "README.md": "# {{name}}\n\n{{description}}\n" } },
  {
    id: "python-stdlib",
    name: "Python Standard Library",
    description: "A source folder, a test folder and an entry point.",
    files: python(`def main() -> None:
    print("Hello from the project")


if __name__ == "__main__":
    main()
`),
  },
  {
    id: "python-cli",
    name: "Python CLI",
    description: "A command line entry point based on argparse.",
    files: python(
      `import argparse


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Command line tool")
    parser.add_argument("--version", action="version", version="0.1.0")
    return parser


def main(argv: list[str] | None = None) -> int:
    build_parser().parse_args(argv)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`,
      "python3 src/main.py --help",
    ),
  },
  {
    id: "python-game",
    name: "Python Game Starter",
    description: "A turn-based loop with the game state kept apart from input.",
    files: python(`from dataclasses import dataclass


@dataclass(frozen=True)
class State:
    turn: int = 0
    over: bool = False


def step(state: State, command: str) -> State:
    """Rules live here, without input or output, so they can be tested."""
    return State(turn=state.turn + 1, over=command.strip().lower() == "quit")


def main() -> None:
    state = State()
    while not state.over:
        try:
            state = step(state, input(f"turn {state.turn}> "))
        except EOFError:
            break


if __name__ == "__main__":
    main()
`),
  },
  {
    id: "static-web",
    name: "Static HTML / CSS / JavaScript",
    description: "A page with its stylesheet and script, without dependencies.",
    files: {
      ".editorconfig": editorconfig,
      ".gitignore": ".env\n",
      "README.md": readme("python3 -m http.server --directory src"),
      "src/index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>{{name}}</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main>
      <h1>{{name}}</h1>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`,
      "src/styles.css": "body {\n  font-family: system-ui, sans-serif;\n  margin: 2rem;\n}\n",
      "src/app.js": '"use strict";\n',
      "tests/.gitkeep": "",
    },
  },
];

export const template = (id: string): Template | undefined => TEMPLATES.find((t) => t.id === id);
