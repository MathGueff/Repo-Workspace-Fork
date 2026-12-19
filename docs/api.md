# API

> **Para que serve:** rotas HTTP, CLI I/O, códigos de erro e contratos
> **Fonte da verdade:** handlers / routers / entrypoints CLI
> **Relacionados:** [arquitetura](arquitetura.md) · [banco-de-dados](banco-de-dados.md) · [seguranca](seguranca.md)

## Convenções

- Prefixo / entrypoint: ver código (`/api`, `/v1`, binário CLI, etc.)
- Auth: ver [seguranca](seguranca.md)

## Superfície

Sem HTTP. Contrato = CLI (`scripts/repo-workspace.mjs`) e config (`repos.config.json`).

Layout e menus: [ambiente-e-operacao](ambiente-e-operacao.md). Contexto: [context](context.md).

| Comando | Entrada | Saída / códigos | Nota |
|---|---|---|---|
| `dev` / `setup` (fase paralela) | Multiselect ou CLI; depois, comandos digitados (`start`, `stop`, `restart`, `add`, `remove`, `install`, `test`, `sync`…) | Ctrl+C ou `q` para todos e sai com exit 0 (`Encerrado.`) | Sem TTY, encerra quando todos os servidores saem |
| `pull` | Multiselect, `--all` ou nomes (sem branch) | Por repo: `ok` / `erro` / `pulado`; exit `1` se erro ou pulado | `git pull --ff-only`; dirty → pulado; detached / falha ff → erro |
| demais modos | ver [ambiente-e-operacao](ambiente-e-operacao.md) | | |

Mensagem do confirm (stderr / `prompts`): `Parou os servidores dev. Quer escolher repositórios de novo com a mesma seleção marcada?`
