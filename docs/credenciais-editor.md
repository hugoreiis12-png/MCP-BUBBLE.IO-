# Credenciais do editor e renovação automática

O plano de design usa três credenciais da **conta** Bubble:

| Variável | O que é | Validade |
|---|---|---|
| `BUBBLE_EDITOR_SESSION` | Cookie da conta: `meta_live_u2main=…; meta_live_u2main.sig=…` | Longa; o Bridge absorve os `Set-Cookie` que o editor devolver |
| `BUBBLE_EDITOR_FIREBASE_REFRESH_TOKEN` | Refresh token do Firebase da conta (projeto `bubble-workflow`) | Até ser revogado (logout geral, troca de senha) |
| `BUBBLE_EDITOR_FIREBASE_API_KEY` | API key web do Firebase do editor (`AIza…`) | Fixa |

`BUBBLE_EDITOR_FIREBASE_TOKEN` (o JWT do header `meta-firebase_workflow`) passa a ser
opcional: com o refresh token e a API key, o Bridge gera um JWT novo sempre que faltam
menos de 5 minutos para o atual expirar — antes de cada chamada ao editor e, no `serve`,
num timer de 1 minuto.

O estado renovado fica em `BUBBLE_EDITOR_CREDENTIALS_FILE` (chmod 600; no Docker,
`/data/editor-credentials.json`). Se você trocar as credenciais no ambiente, o estado
antigo é descartado automaticamente.

> **Raio de impacto:** estas credenciais alcançam todos os apps que a conta edita.
> Nunca as cole em chat, commit, ticket ou log.

## Como capturar (uma vez)

No Chrome, com o editor do app aberto e logado, abra o DevTools (F12) → Console e rode:

```js
(async () => {
  const db = await new Promise((ok, err) => { const r = indexedDB.open("firebaseLocalStorageDb"); r.onsuccess = () => ok(r.result); r.onerror = err; });
  const rows = await new Promise((ok) => { const q = db.transaction("firebaseLocalStorage").objectStore("firebaseLocalStorage").getAll(); q.onsuccess = () => ok(q.result); });
  const user = rows.find((r) => r.value?.stsTokenManager?.refreshToken);
  if (!user) return console.warn("Sem usuário do Firebase — recarregue o editor e rode de novo.");
  const apiKey = user.fbase_key.split(":")[2];
  const lines = [
    `BUBBLE_EDITOR_FIREBASE_REFRESH_TOKEN='${user.value.stsTokenManager.refreshToken}'`,
    `BUBBLE_EDITOR_FIREBASE_API_KEY='${apiKey}'`,
  ].join("\n");
  console.log(lines);
  console.log("Copie as duas linhas acima — cole no .env (ou nas variáveis da stack, sem as aspas).");
})();
```

O cookie `.sig` é `HttpOnly` (nenhum script o lê): copie `meta_live_u2main` e
`meta_live_u2main.sig` em **Application → Cookies** ou do header `cookie` de uma
requisição `/appeditor/*` na aba **Network**.

## Conferir

```bash
node dist/cli.js doctor
```

O bloco `editor.credenciais` mostra `renovacao: "automática"` e quando o JWT atual expira.
Se o Firebase recusar o refresh token, o log diz `Firebase recusou o refresh token` — capture
de novo com o script acima.
