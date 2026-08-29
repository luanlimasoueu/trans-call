# Twilio Trial Gather

Mini app para fazer uma chamada com perguntas em sequência via `Gather speech`.

## Deploy na Vercel

Esta versão foi preparada para funcionar na Vercel como:

- `index.html` na raiz para o front
- `api/start.js` para iniciar a ligação
- `api/twilio/voice.js` para abrir a primeira pergunta
- `api/twilio/answer.js` para receber as respostas

### Fluxo

1. Você publica o repositório no GitHub.
2. Importa o projeto na Vercel.
3. Abre a URL do deploy.
4. Preenche:
   - seu número
   - `Twilio from number`
   - `Twilio Account SID`
   - `Twilio Auth Token`
   - perguntas do frete, uma por linha
5. Clica em `Salvar e ligar`.

O webhook público é o próprio domínio da Vercel.

## Importante

- No trial, o número de destino precisa estar verificado.
- As credenciais informadas na tela são enviadas para a função serverless quando você inicia a ligação.
- Se a Twilio bloquear o webhook customizado no trial, isso é limitação da conta trial.

## Arquivos principais

- [Front Vercel](/Users/luanlima/Desktop/github/trans-call/trans-call/index.html)
- [API start](/Users/luanlima/Desktop/github/trans-call/trans-call/api/start.js)
- [Webhook voice](/Users/luanlima/Desktop/github/trans-call/trans-call/api/twilio/voice.js)
- [Webhook answer](/Users/luanlima/Desktop/github/trans-call/trans-call/api/twilio/answer.js)
- [Helpers](/Users/luanlima/Desktop/github/trans-call/trans-call/api/_utils.js)
- [Servidor local](/Users/luanlima/Desktop/github/trans-call/trans-call/server.js)

## Como rodar localmente

1. Instale dependências:

```bash
npm install
```

2. Configure o ambiente:

```bash
cp .env.example .env
```

3. Inicie o servidor:

```bash
npm start
```

4. Abra:

```text
http://localhost:3000
```
