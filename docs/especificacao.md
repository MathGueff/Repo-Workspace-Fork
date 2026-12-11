# Especificação

> **Para que serve:** o que o hub multi-repo faz.
> **Fonte da verdade:** `scripts/repo-workspace.mjs`.
> **Relacionados:** [context](context.md)

## Comandos

| Comando | Papel |
|---|---|
| install / yarn | Instala deps nas subpastas elegíveis (Yarn); repos só-Deno entram na seleção e pulam yarn com aviso |
| dev | Sobe `yarn dev` ou `deno task dev` sob o supervisor; comandos digitados controlam cada servidor; Ctrl+C encerra todos |
| test | Roda testes Yarn (só pastas com `package.json`) |
| setup | install + dev (mesma seleção) |
| switch | Troca branch nos clones com `.git` |
| pull | `git pull --ff-only` nos clones com `.git` |
| open | Ativa repos no Source Control do editor |

## Supervisor do `dev` (`dev` / fase `dev` do `setup`)

Cada repo roda como árvore de processos própria, com saída prefixada no mesmo terminal. Enquanto roda, aceita comandos: `start`, `stop`, `restart`, `ls`, `add`, `remove`, `focus`, `quit` (servidores) e os comandos de repo do hub, `install`, `test`, `pull`, `switch`, `sync`, `create-branch`, `branches`, `open`, que aceitam também repos fora do dev. Ctrl+C ou `q` para todos e encerra com código 0, sem pergunta de reescolha. Sem TTY, encerra sozinho quando todos os servidores saem.

## Runtimes

- **Yarn/Node:** pasta com `package.json`.
- **Deno:** pasta sem `package.json` com `deno.json` e `tasks.dev` (ex.: `nexus`). Não exige `deno.lock`.

## O que não faz

- Não é monorepo de pacotes npm publicados juntos
- Não clona repositórios automaticamente (salvo fluxo explícito do script, se houver)
- Não agrega `deno test` em `yarn test` (fora de escopo atual)
