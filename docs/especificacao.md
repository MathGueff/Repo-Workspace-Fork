# Especificação

> **Para que serve:** o que o hub multi-repo faz.
> **Fonte da verdade:** `scripts/repo-workspace.mjs`.
> **Relacionados:** [context](context.md)

## Comandos

| Comando | Papel |
|---|---|
| install / yarn | Instala deps nas subpastas elegíveis (Yarn); repos só-Deno entram na seleção e pulam yarn com aviso |
| dev | Sobe `yarn dev` ou `deno task dev` sob supervisor interativo (`dev>`); `quit` e Ctrl+C encerram direto |
| test | Roda testes Yarn (só pastas com `package.json`) |
| setup | install + dev supervisionado (mesma seleção) |
| switch | Troca branch nos clones com `.git` |
| pull | `git pull --ff-only` nos clones com `.git` |
| open | Ativa repos no Source Control do editor |

## Supervisor interativo (`dev` / fase `dev` do `setup`)

Durante `yarn dev` (e a etapa `dev` de `yarn setup`), o hub mantém um prompt `dev>` com saída prefixada por repositório, autocompletar por `Tab` e menus internos de seleção quando `<repo>` é omitido:

- **Ciclo de vida por servidor:** `start` (`up`), `stop` (`kill`), `restart` (`rs`, `r`), `add` (`a`), `remove` (`rm`), `focus` (`f`), `ls` (`status`, `ps`), `help` (`h`, `?`) e `quit` (`q`, `.`, `exit`).
- **Diagnóstico sob demanda (`ls`):** consulta portas TCP em `LISTEN`, árvore de processos de watchers (`ts-node-dev`, `nodemon`, `tsx watch`, `node --watch`), branch/upstream/alterações Git e integridade das dependências — exibindo estados `subindo…`, `rodando`, `erro` e `caiu` sem expor URLs de host nem fazer polling em background.
- **Comandos do hub sem sair do `dev`:** `install` (`i`, para o servidor, instala e sobe novamente), `pull` (`pl`), `switch` (`checkout`, `co`), `sync` (`sy`) e `create-branch` (`cb`). `branches` permanece disponível apenas na CLI (`yarn branches`).

## Comportamento ao encerrar (`dev` / fase `dev` do `setup`)

Ctrl+C ou o comando `quit` (`q`, `.`, `exit` ou Ctrl+D) para todos os servidores e encerra diretamente com código 0, sem pergunta de reescolha. Sem TTY, encerra sozinho quando todos os servidores saem.

## Runtimes

- **Yarn/Node:** pasta com `package.json`.
- **Deno:** pasta sem `package.json` com `deno.json` e `tasks.dev` (ex.: `nexus`). Não exige `deno.lock`.

## O que não faz

- Não é monorepo de pacotes npm publicados juntos
- Não clona repositórios automaticamente (salvo fluxo explícito do script, se houver)
- Não agrega `deno test` em `yarn test` (fora de escopo atual)
