# Changelog

Todas as mudanças notáveis deste projeto serão documentadas neste arquivo.

O formato segue [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/)
e este projeto adere ao [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [Unreleased]

### Adicionado

- Dentro do `yarn dev` num terminal, os comandos que exigem repo abrem, quando chamados sem repo, um menu de seleção (↑/↓ movem, → marca, ← desmarca, espaço alterna, `a` marca todos, Enter confirma, Esc cancela). O menu usa o mesmo leitor de teclado do prompt `dev>`, sem abrir um segundo sobre o stdin: `start` (lista os parados), `stop` (os que rodam), `restart`, `add` (os que estão fora do dev), `remove`, `install`, `test`, `switch <branch>`, `sync <branch>` e `create-branch <nova> <origem>` (os repos do dev; um de fora continua valendo pelo nome) e `focus` (abre marcado com o foco atual; nenhum marcado volta a mostrar todos). Enquanto o menu está aberto, a saída dos servidores fica guardada e aparece ao fechar. `pull`, `branches` e `open` sem repo seguem usando os repos do dev; sem terminal, nada muda.

- `ls` dentro do `yarn dev` mostra o host local de cada servidor, a partir das portas TCP em LISTEN da árvore de processos dele (não do texto do log), em ordem de porta. Marca "subindo…" até a primeira porta aparecer, com um aviso "no ar" quando aparece. Depois da janela de boot (3 minutos por padrão) sem porta, mostra "rodando · host não detectado". O `ls` consulta na hora e mostra "host fechado" quando o processo segue vivo mas a porta fechou. A consulta é uma só para todos os servidores: no Windows, `netstat` (cerca de 30 ms), e a tabela de processos só é lida com processo novo escutando; no Linux e no macOS, `lsof` + `ps`. O inspector do Node, em qualquer porta, fica de fora: só os processos iniciados com `--inspect`/`--inspect-brk`/`--inspect-wait` recebem um `GET /json/version` por porta nova para identificá-lo, e os outros nunca recebem requisição. Veja "Como o `yarn dev` acha o host" em `docs/ambiente-e-operacao.md`.

- `repos.config.json` aceita `hostsByRepo` (nome por porta e portas a esconder no `ls`, ex.: `"core": { "labels": { "3000": "app" }, "ignore": [3011] }`) e `hostDetection` (`throttleMs`, `idleMs` e `bootWindowMs` da detecção de host).

- Depois de cada `yarn` (no `yarn install`, no `install` do dev e no install automático de pull/switch/sync), o hub confere os módulos nativos no padrão node-pre-gyp (ex.: `canvas`, `bcrypt`) e roda o script `install` dos que ficaram sem binário. O yarn v1 apaga o `build/` deles ao recopiar do cache e não roda o script de novo, o que quebrava o core com "Cannot find module '../build/Release/canvas.node'". Se esse reparo falhar, só aparece um aviso.

- `yarn pull`, `yarn switch` e `yarn sync` rodam o `yarn` sozinhos nos repos em que `package.json` ou o lockfile mudaram, ou que já estavam com dependências desatualizadas (o "deps mudaram" do `ls`), igual aos mesmos comandos dentro do `yarn dev`. Se o `yarn` falhar, o comando sai com código 1.

- Dentro do `yarn dev`, os comandos de repo do hub ficam disponíveis com o mesmo código de fora: `test`, `create-branch` (`cb`) e `open` entram junto de `install`, `pull`, `switch`, `sync` e `branches`, e todos aceitam repos fora do dev. Novo `remove` (`rm`) tira um repo do dev; `restart` vira o nome principal (`rs`, `r`), `quit` ganha o alias `.` e `checkout` vira alias de `switch`. Em `switch`, `sync` e `create-branch` os repos vêm primeiro, dentro e fora do dev (`yarn sync core main`, `yarn create-branch core feature/x main`; antes era `yarn sync main -- core`). A ajuda lista os servidores na ordem start, stop, restart, ls, add, remove, focus, quit.
- `ls` dentro do `yarn dev` mostra, além do estado e pid, tempo no ar, reinícios e queda (código e horário) de cada servidor, mais branch, atrás/à frente do upstream, arquivos alterados, dependências desatualizadas e branch trocada desde o start.
- `help` dentro do `yarn dev` abre a ajuda numa janela de console própria (Windows), dimensionada para a tabela; `help -i` mantém a ajuda no terminal, que também é o fallback quando a janela não abre.
- `focus <repo...>` / `focus all` dentro do `yarn dev`: mostra só os logs dos repos escolhidos, mantendo os avisos ` DEV `; o prompt indica o foco e as últimas 100 linhas de cada repo oculto são reexibidas ao voltar ao foco.
- Saída do supervisor do `dev` separada dos logs dos servidores: selo ` DEV ` com fundo, horário e ícone/cor por tipo (`▶` `✔` `⚠` `✖` `■`), linha inteira em vermelho quando um servidor cai e respostas de `ls` / `help` / `branches` / `pull` / `checkout` / `sync` entre réguas. Eventos de ciclo de vida (`parado`, `saiu`) passam a usar o selo em vez do prefixo do repo.
- `add <repo...>` dentro do `yarn dev` / fase `dev` do `yarn setup`: sobe um repo que ficou fora da seleção sem reiniciar os outros; `add` sem repo lista os que estão fora.
- Dentro do `yarn dev` / fase `dev` do `yarn setup`: `install <repo>` (para o servidor, roda `yarn` e sobe de novo), `pull [repo...]`, `switch <repo...> <branch>`, `sync <repo...> <branch>` e `branches`, reaproveitando as regras do `yarn pull` / `yarn switch` / `yarn sync`. Depois de pull/switch/sync, roda o `install` sozinho nos repos em que arquivos de dependência mudaram (para o servidor, instala e sobe de novo).
- `yarn dev` / fase `dev` do `yarn setup` passam a rodar sob um supervisor próprio no lugar do `concurrently`: enquanto os servidores rodam, `rs <repo>`, `stop <repo>`, `start <repo>` e `ls` reiniciam, param, sobem ou listam um servidor sem derrubar os outros (mata a árvore de processos, com `taskkill /T` no Windows). Ctrl+C ou `q` para todos e encerra direto, sem a pergunta de reescolha (a seleção muda em execução com `add` / `stop`).
- Comando `yarn pull` (`repos:pull`): `git pull --ff-only` em lote nos clones com `.git`, com a mesma UX de seleção do `yarn switch` (menu, `--all` ou nomes na CLI). Working tree sujo pula o repo; HEAD detached ou falha de pull (incl. sem fast-forward) conta como erro naquele item; sem stash, rebase ou force.
- Suporte a repositórios Deno (`deno.json` + `tasks.dev`) em `yarn install` / `yarn dev` / `yarn setup` (ex.: `nexus`); skip de yarn na install e `deno task dev` na fase paralela.
- Living docs (hub `docs/context.md`), arquivos de comunidade e README no padrão board#7.
