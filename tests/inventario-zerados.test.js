const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '..', 'webapp', 'app.js'), 'utf8');
const trecho = app.match(/const invAguardandoContagem[\s\S]*?\nfunction isZerado[\s\S]*?\n}/);

test('inventário: zerado e sem contagem saem da tela', () => {
  assert.ok(trecho, 'isZerado não encontrado');
  const { isZerado, invAguardandoContagem } = new Function(
    `${trecho[0]}; return { isZerado, invAguardandoContagem };`)();

  for (const countedQty of ['0', 0, '0.00', '', null, undefined]) {
    assert.strictEqual(isZerado({ code: '1', countedQty }), true, `deveria ocultar ${JSON.stringify(countedQty)}`);
  }
  for (const countedQty of ['5', 1, '1.2']) {
    assert.strictEqual(isZerado({ code: '1', countedQty }), false);
  }

  // Recém-adicionado por bipe fica na tela até receber a quantidade.
  invAguardandoContagem.add('2');
  assert.strictEqual(isZerado({ code: '2', countedQty: '' }), false);
  assert.strictEqual(isZerado({ code: '2', countedQty: '0' }), true);
});
