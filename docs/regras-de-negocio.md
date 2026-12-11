# Regras de negócio

> **Para que serve:** algoritmos e regras do domínio que a IA não deve reinventar
> **Fonte da verdade:** módulos de domínio no código
> **Relacionados:** [especificacao](especificacao.md) · [api](api.md) · [banco-de-dados](banco-de-dados.md)

## Regras

1. O hub não substitui o Git de cada clone — só orquestra comandos.
2. Raiz operacional = pasta do hub ou `--root` / `REPOS_ROOT`.
3. `install` / `dev` / `setup`: subpastas com `package.json` **ou** só-Deno com `deno.json` e `tasks.dev` (string não vazia). `yarn test` continua só em pastas com `package.json`. `switch` / `pull` / `open`: pastas com `.git`.
4. Só-Deno na install: não roda `yarn`; avisa e segue (seleção só-Deno → exit 0).
5. Fase dev: `yarn dev` se houver script; senão `deno task dev` quando elegível. Prefere yarn quando ambos existem.
6. Sem `deno` no PATH, seleção com comando Deno falha antes do paralelo.
7. Ctrl+C (ou `q`) no `dev` / fase `dev` do `setup` para todos os servidores e encerra, sem reescolha. Mudar a seleção em execução é com `add` / `stop`.
8. Parar um servidor mata a árvore de processos inteira (`taskkill /T /F` no Windows; grupo de processos nos demais).
9. `install` dentro do dev para o servidor antes do `yarn` e só o sobe de novo se o `yarn` passar. `pull` / `switch` / `sync` / `create-branch` não reiniciam o servidor, salvo quando arquivos de dependência mudaram (aí rodam o `install` sozinhos, como `yarn pull` / `switch` / `sync` fora do dev), e seguem as regras de `yarn pull` / `switch` / `sync` (sujo → pulado; sem stash, rebase ou force).
10. Só uma operação de repo (`install`, `test`, `pull`, `switch`, `sync`, `create-branch`, `open`) roda por vez dentro do dev. `test` não para o servidor; `install` de um repo fora do dev só roda o `yarn`.
