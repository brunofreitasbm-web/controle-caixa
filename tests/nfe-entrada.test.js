const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { db, initDb } = require('../config/database');
const { logar, deslogar, bearer } = require('./helpers/login');

const get = (sql, p) => new Promise((ok, no) => db.get(sql, p, (e, r) => (e ? no(e) : ok(r))));

test('NF-e ganha entradaOkEm quando fica sem faltas, e perde se voltar a faltar', async (t) => {
  await new Promise(ok => initDb(ok));
  const auth = bearer(await logar('NfeCons', 'consultora'));
  t.after(() => deslogar('NfeCons'));
  const app = express();
  app.use(express.json());
  app.use('/api', require('../routes/financeiro'));
  const server = app.listen(0);
  const numero = `teste-${Date.now()}`;
  t.after(() => { server.close(); db.run('DELETE FROM nfs WHERE numero = ?', [numero]); });
  const url = `http://127.0.0.1:${server.address().port}/api/nfs`;
  const enviar = (method, caminho, body) => fetch(url + caminho, { method, headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body) });
  const info = async () => JSON.parse((await get('SELECT info FROM nfs WHERE numero = ?', [numero])).info);
  const contar = (qtd) => enviar('PATCH', `/${numero}_9175/item/A`, { countedQty: qtd });

  await enviar('POST', '', { numero, info: { targetStore: '9175' }, products: [{ code: 'A', nfQty: 2, countedQty: '' }] });
  await contar(1);
  assert.equal((await info()).entradaOkEm, undefined);
  await contar(2);
  const marcada = (await info()).entradaOkEm;
  assert.ok(marcada);
  // Um PUT com o info antigo do aparelho não zera a data.
  await enviar('PUT', `/${numero}_9175`, { info: { targetStore: '9175' } });
  assert.equal((await info()).entradaOkEm, marcada);
  await contar(1);
  assert.equal((await info()).entradaOkEm, undefined);
  // Com falta, a data da última contagem é o que arquiva a nota.
  const ultima = (await info()).ultimaContagemEm;
  assert.ok(ultima);
  await enviar('PUT', `/${numero}_9175`, { info: { targetStore: '9175' } });
  assert.equal((await info()).ultimaContagemEm, ultima);
  await contar('');
  assert.equal((await info()).ultimaContagemEm, undefined);
});
