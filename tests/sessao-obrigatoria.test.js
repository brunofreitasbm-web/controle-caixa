// Sessão obrigatória: o app inteiro (server.js), rota por rota, sem sessão e com o papel errado.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = '';
delete process.env.CACAU_EXIGIR_SESSAO;
delete process.env.CRON_SECRET;
const app = require('../server');
const { db } = require('../config/database');
const { logar, deslogar, bearer } = require('./helpers/login');

const run = (sql, params = []) => new Promise((ok, no) => db.run(sql, params, (e) => (e ? no(e) : ok())));
const get = (sql, params = []) => new Promise((ok, no) => db.get(sql, params, (e, r) => (e ? no(e) : ok(r))));
const NOMES = ['SODonoNovo', 'SOOwner', 'SOLider', 'SOCons', 'SOOutra', 'SONovata', 'SOFantasma'];

let server;
let base;
let owner;
let lider;
let cons;

async function api(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? bearer(token) : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

before(async () => {
  while (!global.vapidPublicKey) await new Promise((ok) => setTimeout(ok, 50)); // initDb do server.js
  owner = await logar('SOOwner', 'owner');
  lider = await logar('SOLider', 'consultora_dashboard');
  cons = await logar('SOCons', 'consultora');
  await logar('SOOutra', 'consultora');
  server = app.listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  delete process.env.CACAU_EXIGIR_SESSAO;
  for (const n of NOMES) await run('DELETE FROM pins WHERE usuario = ?', [n]);
  await run("DELETE FROM ponto_registros WHERE id LIKE 'so-%'");
  await deslogar(...NOMES);
  server.close();
});

const PROTEGIDAS = [
  ['GET', '/logs'], ['GET', '/config'], ['POST', '/config'], ['POST', '/subscribe'],
  ['DELETE', '/pins/x'], ['POST', '/colaboradores'], ['POST', '/colaboradores/x/reset-biometria'],
  ['DELETE', '/colaboradores/x'], ['POST', '/colaboradores/x/ativo'], ['POST', '/notificar-gestao'],
  ['GET', '/registros'], ['GET', '/registros/x/foto'], ['POST', '/registros'], ['PUT', '/registros/x'], ['DELETE', '/registros/x?usuario=Bruno'],
  ['POST', '/solicitacoes-retirada'], ['GET', '/solicitacoes-retirada'],
  ['POST', '/solicitacoes-retirada/x/autorizar'], ['POST', '/solicitacoes-retirada/x/recusar'],
  ['GET', '/nfs'], ['POST', '/nfs'], ['PUT', '/nfs/x'], ['PATCH', '/nfs/x/item/y'], ['POST', '/nfs/x/concluir'],
  ['POST', '/nfs/x/conferencia'], ['DELETE', '/nfs'], ['DELETE', '/nfs/x'],
  ['GET', '/inventario?loja=9175'], ['PUT', '/inventario/9175/x'], ['POST', '/inventario/bulk'], ['DELETE', '/inventario/9175/x'],
  ['GET', '/metas'], ['POST', '/metas/importar'], ['DELETE', '/metas/1'], ['GET', '/vendas-horarias?loja=x&data=y'], ['POST', '/vendas-horarias'],
  ['POST', '/metas-lojas/importar'], ['GET', '/metas-lojas/dia?loja=x&data=y'], ['GET', '/metas-lojas/mes?loja=x&competencia=y'],
  ['POST', '/vendas/registrar'], ['GET', '/vendas/hoje?operacao=x&data=y'],
  ['POST', '/ponto/sync'], ['POST', '/ponto/ajuste'], ['GET', '/ponto/historico?usuario=x'], ['GET', '/ponto/relatorio'],
  ['POST', '/ponto/folha-email'], ['GET', '/ponto/biometria/x'], ['POST', '/ponto/biometria'],
  ['GET', '/auditoria-docs?actorUsuario=Bruno'], ['GET', '/auditoria-docs/x/arquivo?actorUsuario=Bruno'], ['POST', '/auditoria-docs'],
  ['PUT', '/auditoria-docs/x'], ['DELETE', '/auditoria-docs/x'],
  ['GET', '/nfe'], ['POST', '/nfe'], ['PUT', '/nfe/x/status'], ['DELETE', '/nfe/x'],
];

test('sem sessão (ou com token inválido) toda rota protegida responde 401 com { error }', async () => {
  for (const [metodo, rota] of PROTEGIDAS) {
    for (const token of [undefined, 'a'.repeat(64)]) {
      const r = await api(metodo, rota, metodo === 'GET' ? undefined : {}, token);
      assert.equal(r.status, 401, `${metodo} ${rota}`);
      assert.ok(r.body.error, `${metodo} ${rota}`);
    }
  }
});

test('papel errado responde 403', async () => {
  const soOwner = [
    ['DELETE', '/registros/x?usuario=Bruno'], ['DELETE', '/pins/x'], ['DELETE', '/nfs'], ['DELETE', '/nfs/x'],
    ['GET', '/nfe'], ['POST', '/nfe'], ['PUT', '/nfe/x/status'], ['DELETE', '/nfe/x'],
    ['PUT', '/auditoria-docs/x'], ['DELETE', '/auditoria-docs/x'], ['POST', '/solicitacoes-retirada/x/autorizar'],
  ];
  for (const [metodo, rota] of soOwner) {
    for (const token of [cons, lider]) {
      assert.equal((await api(metodo, rota, metodo === 'GET' ? undefined : {}, token)).status, 403, `${metodo} ${rota}`);
    }
  }
  for (const [metodo, rota] of [['POST', '/metas/importar'], ['DELETE', '/metas/1'], ['POST', '/metas-lojas/importar'], ['POST', '/config']]) {
    assert.equal((await api(metodo, rota, { chave: 'so_teste', valor: '1' }, cons)).status, 403, `${metodo} ${rota}`);
  }
  // A Líder grava o cadastro das operações, não as demais chaves.
  assert.equal((await api('POST', '/config', { chave: 'contadorEmail', valor: 'x' }, lider)).status, 403);
});

test('rotas públicas seguem sem sessão e sem dado pessoal', async () => {
  for (const rota of ['/ping', '/vapidPublicKey', '/codbarra-consulta', '/pins', '/colaboradores']) {
    assert.equal((await fetch(base + rota)).status, 200, rota);
  }
  await run("UPDATE colaboradores SET cpf = '1', telefone = '2', email = 'a@b' WHERE nome = 'SOCons'");
  const c = (await api('GET', '/colaboradores')).body.find((x) => x.nome === 'SOCons');
  for (const k of ['cpf', 'telefone', 'email', 'dataNascimento', 'dataAdmissao']) assert.equal(k in c, false, k);
  assert.equal(c.role, 'consultora');
});

test('ponto: cada um vê o próprio; gestor vê todos', async () => {
  const reg = (id, usuario) => ({ id, usuario, timestamp: new Date().toISOString(), tipo: 'ENTRADA', gps: '0,0', accuracy: 1, photo: null, hash: 'h' });
  assert.equal((await api('POST', '/ponto/sync', { records: [reg('so-1', 'SOCons'), reg('so-2', 'SOOutra')] }, cons)).status, 200);

  assert.equal((await api('GET', '/ponto/historico?usuario=SOOutra', undefined, cons)).status, 403);
  assert.equal((await api('GET', '/ponto/historico', undefined, cons)).body.registros.length, 1);
  assert.equal((await api('GET', '/ponto/historico?usuario=SOOutra', undefined, lider)).status, 200);

  const nomes = async (token, query = '') => new Set((await api('GET', `/ponto/relatorio${query}`, undefined, token)).body.registros.map((r) => r.usuario));
  assert.deepEqual([...await nomes(cons, '?usuario=SOOwner')], ['SOCons']);
  const todos = await nomes(owner);
  assert.ok(todos.has('SOCons') && todos.has('SOOutra'));
});

test('primeiro PIN: público só para colaborador cadastrado, e devolve a sessão', async () => {
  assert.equal((await api('POST', '/pins', { usuario: 'SOFantasma', pin: '1234' })).status, 403);
  await run("INSERT OR REPLACE INTO colaboradores (nome, role, criadoEm) VALUES ('SONovata', 'consultora', 'x')");
  const r = await api('POST', '/pins', { usuario: 'SONovata', pin: '1234' });
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/registros', undefined, r.body.token)).status, 200);
});

test('trocar o PIN, resetar, desativar ou excluir derruba as sessões; TTL de 30 dias', async () => {
  const vale = async (token) => (await api('GET', '/config', undefined, token)).status === 200;
  const nova = () => logar('SOOutra', 'consultora');
  await run("INSERT OR REPLACE INTO pins (usuario, pin) VALUES ('SOOutra', '0000')");

  const atual = await nova();
  const antiga = await nova();
  const linha = await get("SELECT criado_em, expira_em FROM sessoes_auth WHERE usuario = 'SOOutra' LIMIT 1");
  assert.equal(new Date(linha.expira_em) - new Date(linha.criado_em), 30 * 24 * 3600 * 1000);

  assert.equal((await api('POST', '/pins', { usuario: 'SOOutra', pin: '5678' }, atual)).status, 200);
  assert.equal(await vale(atual), true, 'quem troca o próprio PIN continua logado');
  assert.equal(await vale(antiga), false);

  assert.equal((await api('DELETE', '/pins/SOOutra', undefined, owner)).status, 200);
  assert.equal(await vale(atual), false);

  const antesDeDesativar = await nova();
  assert.equal((await api('DELETE', '/colaboradores/SOOutra', undefined, owner)).status, 200);
  assert.equal((await api('POST', '/colaboradores/SOOutra/ativo', { ativo: true }, owner)).status, 200);
  assert.equal(await vale(antesDeDesativar), false, 'religar não ressuscita o token');

  const antesDeExcluir = await nova();
  await run("DELETE FROM colaboradores WHERE nome = 'SOOutra'");
  assert.equal(await vale(antesDeExcluir), false);
});

test('CACAU_EXIGIR_SESSAO=0 volta ao comportamento antigo', async () => {
  process.env.CACAU_EXIGIR_SESSAO = '0';
  try {
    assert.equal((await api('GET', '/registros')).status, 200);
    assert.equal((await api('GET', '/nfe')).status, 200);
    assert.equal((await api('GET', '/ponto/relatorio')).status, 200);
    assert.equal((await api('DELETE', '/registros/x?usuario=Bruno')).status, 200);
    assert.equal((await api('DELETE', '/registros/x?usuario=Outro')).status, 403);
    // O que já exigia sessão continua exigindo.
    assert.equal((await api('DELETE', '/pins/x')).status, 401);
  } finally {
    delete process.env.CACAU_EXIGIR_SESSAO;
  }
});

test('owner sem PIN não cria o primeiro PIN pela tela pública; com sessão de owner cria', async () => {
  await logar('SODonoNovo', 'owner');
  await run('DELETE FROM sessoes_auth WHERE usuario = ?', ['SODonoNovo']);
  assert.equal((await api('POST', '/pins', { usuario: 'SODonoNovo', pin: '1234' })).status, 403);
  const consultora = await logar('SOCons', 'consultora');
  assert.equal((await api('POST', '/pins', { usuario: 'SODonoNovo', pin: '1234' }, consultora)).status, 403);
  assert.equal((await api('POST', '/pins', { usuario: 'SODonoNovo', pin: '1234' }, owner)).status, 200);
});
