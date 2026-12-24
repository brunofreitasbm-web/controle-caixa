// Conferência de NF-e em pacote, GET /nfs sem gravação, limpeza de fotos e fila de e-mail.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.DATABASE_URL = '';
const { db, initDb, dbGetAsync, dbRunAsync } = require('../config/database');
const { apagarFotosAntigas } = require('../services/limpeza-fotos');
const { logar, deslogar, bearer } = require('./helpers/login');

let server;
let url;
let auth;
const numero = `pacote-${Date.now()}`;

before(async () => {
  await new Promise(ok => initDb(ok));
  // A autoria gravada é a da sessão.
  auth = { Teste: bearer(await logar('Teste', 'consultora')), Outra: bearer(await logar('Outra', 'consultora')) };
  const app = express();
  app.use(express.json());
  app.use('/api', require('../routes/financeiro'));
  server = app.listen(0, '127.0.0.1');
  await new Promise(ok => server.once('listening', ok));
  url = `http://127.0.0.1:${server.address().port}/api/nfs`;
});

after(async () => {
  await dbRunAsync('DELETE FROM nfs WHERE numero LIKE ?', [`${numero}%`]);
  await dbRunAsync("DELETE FROM registros WHERE id LIKE 'foto-teste-%'");
  await dbRunAsync("DELETE FROM registros_fa WHERE id LIKE 'foto-teste-%'");
  await deslogar('Teste', 'Outra');
  server.close();
});

const enviar = async (method, caminho, body) => {
  const headers = { 'Content-Type': 'application/json', ...auth[(body && body.usuario) || 'Teste'] };
  const res = await fetch(url + caminho, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const linha = async (n) => {
  const r = await dbGetAsync('SELECT info, products FROM nfs WHERE numero = ?', [n]);
  return { info: JSON.parse(r.info), products: JSON.parse(r.products) };
};
const esperar = () => new Promise(ok => setTimeout(ok, 15));

test('POST /nfs/:numero/conferencia grava o pacote e o reenvio não muda nada', async () => {
  await enviar('POST', '', {
    numero, info: { targetStore: '9175' },
    products: [{ code: 'A', nfQty: 2, countedQty: '' }, { code: 'B', nfQty: 3, countedQty: '1' }]
  });
  const pacote = {
    loja: '9175', usuario: 'Teste',
    itens: [
      { code: 'A', countedQty: 2, stockCreditedUnits: 20, stockCreditApplied: true, stockCreditedAt: '2026-01-01T00:00:00.000Z' },
      { code: 'DESCONHECIDO', countedQty: 9 }
    ]
  };

  const r1 = await enviar('POST', `/${numero}_9175/conferencia`, pacote);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.success, true);
  assert.ok(r1.body.concluidaEm);
  assert.equal(r1.body.info.concluidaPor, 'Teste');
  assert.equal(r1.body.info.entradaOkEm, undefined); // B segue com falta
  assert.ok(r1.body.info.ultimaContagemEm);

  const gravado = await linha(numero);
  assert.equal(gravado.products.length, 2);
  assert.equal(gravado.products[0].countedQty, '2');
  assert.equal(gravado.products[0].conferidoPor, 'Teste');
  assert.equal(gravado.products[0].stockCreditedUnits, 20);
  assert.equal(gravado.products[0].stockCreditApplied, true);
  assert.deepEqual(gravado.products[1], { code: 'B', nfQty: 3, countedQty: '1' });

  await esperar();
  const r2 = await enviar('POST', `/${numero}/conferencia`, { ...pacote, usuario: 'Outra' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.concluidaEm, r1.body.concluidaEm);
  assert.deepEqual(await linha(numero), gravado);

  // Mudar uma contagem gera nova conclusão e, sem faltas, a data de entrada.
  const r3 = await enviar('POST', `/${numero}/conferencia`, { loja: '9175', usuario: 'Outra', itens: [{ code: 'B', countedQty: 3 }] });
  assert.notEqual(r3.body.concluidaEm, r1.body.concluidaEm);
  assert.equal(r3.body.info.concluidaPor, 'Outra');
  assert.ok(r3.body.info.entradaOkEm);
});

test('conferencia com código repetido grava cada linha pelo idx', async () => {
  const rep = `${numero}-rep`;
  await enviar('POST', '', {
    numero: rep, info: { targetStore: '9175' },
    products: [{ code: 'A', nfQty: 1, countedQty: '' }, { code: 'B', nfQty: 1, countedQty: '' }, { code: 'A', nfQty: 4, countedQty: '' }]
  });
  const contadas = async () => (await linha(rep)).products.map(p => p.countedQty);
  const conferir = (itens) => enviar('POST', `/${rep}/conferencia`, { loja: '9175', usuario: 'Teste', itens });

  const r = await conferir([{ idx: 0, code: 'A', countedQty: 1 }, { idx: 2, code: 'A', countedQty: 4 }]);
  assert.equal(r.status, 200);
  assert.deepEqual(await contadas(), ['1', '', '4']);

  // Posição que não bate com o código: vale a n-ésima ocorrência dele.
  await conferir([{ idx: 7, code: 'A', countedQty: 5 }, { idx: 8, code: 'A', countedQty: 6 }]);
  assert.deepEqual(await contadas(), ['5', '', '6']);

  // Sem idx, segue valendo a primeira linha do código.
  await conferir([{ code: 'A', countedQty: 9 }]);
  assert.deepEqual(await contadas(), ['9', '', '6']);
});

test('conferencia responde 404 para nota inexistente ou de outra operação', async () => {
  const pacote = { loja: '4304', usuario: 'Teste', itens: [] };
  assert.equal((await enviar('POST', `/${numero}/conferencia`, pacote)).status, 404);
  assert.equal((await enviar('POST', '/nao-existe/conferencia', pacote)).status, 404);
  assert.equal((await enviar('POST', `/${numero}/conferencia`, { loja: '9175' })).status, 400);
});

test('GET /nfs não grava', async () => {
  const antiga = `${numero}-antiga`;
  const info = JSON.stringify({ targetStore: '9175' });
  await dbRunAsync('INSERT INTO nfs (numero, info, products, criadoEm) VALUES (?, ?, ?, ?)',
    [antiga, info, JSON.stringify([{ code: 'A', nfQty: 1, countedQty: '1' }]), new Date().toISOString()]);

  const originalRun = db.run;
  let gravacoes = 0;
  db.run = (...args) => { gravacoes++; return originalRun(...args); };
  try {
    assert.equal((await enviar('GET', '')).status, 200);
    await esperar();
  } finally {
    db.run = originalRun;
  }
  assert.equal(gravacoes, 0);
  assert.equal((await dbGetAsync('SELECT info FROM nfs WHERE numero = ?', [antiga])).info, info);

  // Quem preenche as datas antigas é a migração única do initDb.
  await dbRunAsync("DELETE FROM configuracoes WHERE chave = 'backfill_nf_datas'");
  await new Promise(ok => initDb(ok));
  const preenchido = (await linha(antiga)).info;
  assert.ok(preenchido.entradaOkEm);
  assert.ok(preenchido.ultimaContagemEm);
  await new Promise(ok => initDb(ok));
  assert.deepEqual((await linha(antiga)).info, preenchido);
});

test('fotos com mais de 60 dias são apagadas; o registro fica', async () => {
  const agora = new Date('2026-12-24T22:00:00.000Z');
  const dia = (n) => new Date(agora.getTime() - n * 24 * 3600 * 1000).toISOString();
  const casos = [['59', dia(59)], ['61', dia(61)], ['ano', '2025-01-10'], ['br', '15/09/2025']];
  for (const tabela of ['registros', 'registros_fa']) {
    for (const [sufixo, data] of casos) {
      await dbRunAsync(
        `INSERT INTO ${tabela} (id, loja, tipoOperacao, dataOperacao, fundoCaixa, fotoEnvelope) VALUES (?, 'Marambaia', 'Abertura', ?, 10, 'data:image/png;base64,AAAA')`,
        [`foto-teste-${sufixo}`, data]
      );
    }
  }

  await apagarFotosAntigas(agora);

  for (const tabela of ['registros', 'registros_fa']) {
    const temFoto = async (sufixo) => {
      const r = await dbGetAsync(`SELECT fotoEnvelope, fundoCaixa FROM ${tabela} WHERE id = ?`, [`foto-teste-${sufixo}`]);
      assert.equal(Number(r.fundoCaixa || r.fundocaixa), 10);
      return !!r.fotoEnvelope;
    };
    assert.equal(await temFoto('59'), true);
    assert.equal(await temFoto('61'), false);
    assert.equal(await temFoto('ano'), false);
    assert.equal(await temFoto('br'), true); // formato desconhecido: não apaga
  }
});

test('e-mail novo reenvia no máximo 2 falhos, sem enviar o mesmo duas vezes', async () => {
  const nodemailer = require('nodemailer');
  const criarOriginal = nodemailer.createTransport;
  const enviados = [];
  nodemailer.createTransport = () => ({
    sendMail: (opts, cb) => {
      enviados.push(opts.subject);
      const info = { response: 'ok' };
      if (cb) return setTimeout(() => cb(null, info), 20);
      return new Promise(ok => setTimeout(() => ok(info), 20));
    }
  });
  Object.assign(process.env, { SMTP_HOST: 'smtp.test', SMTP_USER: 'a@test', SMTP_PASS: 'x' });
  try {
    const { enviarEmailGenerico, processarFilaEmails } = require('../config/notifications');
    await dbRunAsync("DELETE FROM email_queue");
    await dbRunAsync(
      `INSERT INTO email_queue (id, target_emails, subject, status, attempts, max_attempts, created_at, last_error)
       VALUES ('eq_falhou', 'b@test', 'Antigo', 'pending', 1, 5, ?, 'timeout')`, [new Date().toISOString()]);
    for (const n of [2, 3]) {
      await dbRunAsync(
        `INSERT INTO email_queue (id, target_emails, subject, status, attempts, max_attempts, created_at, last_error)
         VALUES (?, 'b@test', ?, 'pending', 1, 5, ?, 'timeout')`, [`eq_falhou${n}`, `Antigo${n}`, new Date(Date.now() + n * 1000).toISOString()]);
    }

    await enviarEmailGenerico(['b@test'], 'Novo', 'texto');
    assert.deepEqual([...enviados].sort(), ['Antigo', 'Antigo2', 'Novo']);

    await processarFilaEmails();
    assert.deepEqual(enviados.sort(), ['Antigo', 'Antigo2', 'Antigo3', 'Novo']);
    const pendentes = await dbGetAsync("SELECT COUNT(*) AS n FROM email_queue WHERE status <> 'sent'");
    assert.equal(Number(pendentes.n), 0);
  } finally {
    nodemailer.createTransport = criarOriginal;
    await dbRunAsync("DELETE FROM email_queue");
  }
});

test('linha de solicitação de retirada vinda do Postgres (minúsculas) vira camelCase', () => {
  const { normalizeRow } = require('../config/database');
  const linha = normalizeRow({ registroids: '["a"]', solicitadopor: 'x', motivorecusa: 'y', respondidoem: 'z' });
  assert.deepStrictEqual(Object.keys(linha).sort(), ['motivoRecusa', 'registroIds', 'respondidoEm', 'solicitadoPor']);
});
