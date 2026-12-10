# Monitor de processos — PrevFogo e Agiliza Obras

O projeto tem conectores separados para o PrevFogo e para a consulta pública do Agiliza Obras de Maringá. Outros sites podem ser incluídos no registro modular quando forem autorizados.

## Formas de execução

- **Local:** `monitor.mjs` usa Playwright. O PrevFogo usa `ddddocr` localmente; o Agiliza Obras abre o navegador e espera a pessoa confirmar o reCAPTCHA. Snapshots e PDFs ficam na máquina.
- **Vercel:** `app/main.py` expõe a API FastAPI; o PrevFogo usa `ddddocr`, Workflows e Blob privado. O Agiliza Obras aparece como `manual_verification_required`, pois a função agendada não resolve o reCAPTCHA nem envia a consulta.

As duas formas mantêm o mesmo modelo de situação, histórico, guias, documentos e eventos. A API protegida da Vercel prepara a leitura desses dados para o painel futuro; ainda não há uma interface web.

## Execução local atual

Requisitos: Node.js 20 ou superior e Python 3.12.

```powershell
npm install
npx playwright install chromium
uv sync --locked
$env:PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
npm start
```

O arquivo local `data/cases.local.json` é ignorado pelo Git. Não copie o conteúdo dele para `.env.example` ou para o código.

## Preparação Vercel

Arquivos principais:

- `vercel.json`: dois cron jobs diários, às 12:00 e 19:00 UTC, correspondentes a 9h e 16h em Brasília.
- `app/workflows/`: um Workflow por caso; rejeições do CAPTCHA de imagem no PrevFogo geram novas tentativas duráveis, com espera de até 30 minutos. O Agiliza Obras encerra sem retry quando exige validação humana.
- `app/connectors/`: registro modular com interface comum; contém `prevfogo` e `agilizaobras`.
- `app/storage/blob_store.py`: snapshots, eventos, locks e PDFs em um Blob privado.
- `app/main.py`: endpoints de cron, leitura do painel e download autenticado dos PDFs.
- `.vercelignore`: deixa fora do pacote cloud o runner Playwright local, downloads e arquivos de caso locais.

`GET /api/dashboard` entrega situação, histórico, eventos, estado da última consulta e caminhos de download; `GET /api/documents/{case_id}/{document_id}` transmite o PDF. As duas rotas de leitura exigem `Authorization: Bearer <DASHBOARD_TOKEN>`.

Configure no projeto Vercel, quando houver autorização para publicar:

- `MONITOR_CASES_JSON`: lista JSON com `id`, `connector`, `label`, `processNumber`, `cnpj` ou `cpfCnpj`, e `enabled` para cada caso. Use IDs simples e não inclua os dados em arquivos versionados.
- `CRON_SECRET`: segredo aleatório usado para autorizar os dois endpoints de cron.
- `DASHBOARD_TOKEN`: segredo separado para a futura interface e para os endpoints de leitura.
- `BLOB_READ_WRITE_TOKEN`: fornecido pela Vercel ao conectar um Blob privado.

O monitor envia ao workflow apenas o ID do caso e metadados do lock. Processo e CPF/CNPJ ficam nas variáveis de ambiente e não são escritos nos logs do Workflow. Imagens ou tokens de CAPTCHA não são salvos nem enviados a serviços externos.

## Limites do plano gratuito

- No plano Hobby, cada cron só pode executar uma vez por dia e pode atrasar até 59 minutos. A Vercel agenda sempre em UTC; portanto, os horários configurados representam 9h e 16h BRT, mas não garantem execução no minuto exato. [Limites de Cron Jobs](https://vercel.com/docs/cron-jobs/usage-and-pricing)
- Workflows no Hobby incluem 50 mil eventos e 1 GB de dados escritos por mês. A espera de 30 minutos no retry ajuda a conter o consumo se um CAPTCHA ficar falhando por muito tempo. [Preços e limites de Workflows](https://vercel.com/docs/workflows/pricing)
- O Blob no Hobby inclui 1 GB de armazenamento, 10 mil operações simples e 2 mil avançadas por mês. Se os limites forem excedidos, o acesso pode ficar indisponível até a cota ser liberada. [Preços do Blob](https://vercel.com/docs/vercel-blob/usage-and-pricing)
- O SDK Python de Workflows está em beta; a API pode mudar. [Guia Python de Workflows](https://vercel.com/kb/guide/python-and-durable-workflows)
- Os Termos atuais limitam o plano Hobby a uso pessoal ou não comercial e permitem o uso de conteúdo enviado no Hobby para treinamento de modelos de IA. Como este monitor atende uma atividade de trabalho da prefeitura e pode armazenar documentos de processos, confirme a política institucional e os termos aplicáveis antes de enviar dados reais. [Termos da Vercel](https://vercel.com/legal/terms)

Este pacote foi preparado localmente. Nenhum código, CNPJ, processo ou PDF foi enviado à Vercel e nenhum deploy foi feito.

## CAPTCHA e acompanhamento

O `ddddocr` classifica localmente o CAPTCHA de imagem do PrevFogo. Se o portal rejeitar uma resposta, o Workflow aguarda e tenta novamente até aceitar. No Agiliza Obras, o runner local espera a pessoa concluir o reCAPTCHA por padrão. A integração local com PyPasser está disponível, mas permanece desligada: só é usada quando `AGILIZAOBRAS_PYPASSER_ENABLED=true`. Para instalar as dependências opcionais, rode `uv sync --extra local-pypasser`; não é necessário instalar o navegador Python, pois o PyPasser se conecta ao Chromium aberto pelo Playwright do Node. No Vercel Hobby, esse conector registra `manual_verification_required` e não faz uma consulta automática.

O caso informado foi colocado apenas no `data/cases.local.json`, ignorado pelo Git. Os identificadores não foram incluídos em arquivos versionados, enviados à Vercel nem usados em uma consulta nesta implementação.

O monitor apenas consulta informações, registra mudanças e baixa documentos emitidos. Ele não cria guias, não realiza pagamentos e não altera o processo.

O portal informa que a atualização da situação de uma GR-PR pode levar até quatro dias úteis.

- [Acompanhar Processo — PrevFogo](https://www.bombeiros.pr.gov.br/PrevFogo/Pagina/Acompanhar-Processo)
- [Consulta pública — Agiliza Obras](https://agilizaobras.maringa.pr.gov.br/consulta)
- [Perguntas frequentes de Prevenção](https://www.bombeiros.pr.gov.br/FAQ/Perguntas-frequentes-Prevencao)
- [Aviso de migração do PrevFogo](https://www.bombeiros.pr.gov.br/Categoria-de-Pagina/PrevFogo)
