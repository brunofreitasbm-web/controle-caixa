require('dotenv').config();
const dns = require('node:dns');
dns.setDefaultResultOrder('ipv4first');

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');
const cron = require('node-cron');

const { initDb, dbAllAsync, dbGetAsync, dbRunAsync } = require('./config/database');
const {
  agoraBrasilMeta,
  enviarNotificacaoVisao19h,
  processarFilaEmails
} = require('./config/notifications');

const { apagarFotosAntigas } = require('./services/limpeza-fotos');

const authRoutes = require('./routes/auth');
const caixaRoutes = require('./routes/caixa');
const financeiroRoutes = require('./routes/financeiro');
const pontoRoutes = require('./routes/ponto');
const pontoBiometriaRoutes = require('./routes/ponto-biometria');
const vendasRoutes = require('./routes/vendas');
const metasLojasRoutes = require('./routes/metas-lojas');
const metasRoutes = require('./routes/metas');
const inventarioRoutes = require('./routes/inventario');
const auditoriaDocsRoutes = require('./routes/auditoria-docs');
const retiradasRoutes = require('./routes/retiradas');
const nfeRoutes = require('./routes/nfe');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: '15mb' }));

// Auditoria de performance: não havia nenhuma instrumentação de tempo de
// resposta antes disso — só dava pra inferir custo olhando o lado do banco
// (pg_stat_statements). Loga qualquer request que passe do limiar, pra dar
// visibilidade real de qual tela pesa mais no dia a dia.
// Comparação em tempo constante para segredos (hash iguala o tamanho dos dois lados).
function segredoIgual(recebido, esperado) {
  if (typeof recebido !== 'string' || typeof esperado !== 'string' || !recebido || !esperado) return false;
  const nodeCrypto = require('crypto');
  const a = nodeCrypto.createHash('sha256').update(recebido).digest();
  const b = nodeCrypto.createHash('sha256').update(esperado).digest();
  return nodeCrypto.timingSafeEqual(a, b);
}

const LIMIAR_REQUEST_LENTA_MS = 500;
app.use((req, res, next) => {
  const inicio = Date.now();
  res.on('finish', () => {
    const duracaoMs = Date.now() - inicio;
    if (duracaoMs >= LIMIAR_REQUEST_LENTA_MS) {
      // Só o caminho: a query string pode carregar segredo (?secret=) e nomes de usuário.
      console.warn(`[perf] ${req.method} ${String(req.originalUrl).split('?')[0]} — ${duracaoMs}ms (status ${res.statusCode})`);
    }
  });
  next();
});

// Servir os arquivos estáticos da webapp
app.use(express.static(path.join(__dirname, 'webapp')));

// Registrar Rotas Modularizadas
app.use('/api', inventarioRoutes);
app.use('/api', authRoutes);
app.use('/api', caixaRoutes);
app.use('/api', retiradasRoutes);
app.use('/api', financeiroRoutes);
app.use('/api', metasRoutes);
app.use('/api/ponto', pontoRoutes);
app.use('/api/ponto', pontoBiometriaRoutes);
app.use('/api/vendas', vendasRoutes);
app.use('/api/metas-lojas', metasLojasRoutes);
app.use('/api/auditoria-docs', auditoriaDocsRoutes);
app.use('/api/nfe', nfeRoutes);

// ==========================================================================
// BACKUP MENSAL AUTOMÁTICO (silencioso, por e-mail)
// ==========================================================================
const BACKUP_EMAIL_DESTINO = 'brunofreitasbm@gmail.com';
const BACKUP_TABELAS = ['registros', 'nfs', 'boletos', 'colaboradores', 'logs_auditoria'];
// registros guarda a foto do envelope em base64 (pode passar de
// 1MB por linha) — o backup por e-mail nunca manda a foto mesmo, então nem
// vale a pena trazer a coluna do banco: exclui direto na query em vez de
// buscar tudo e descartar depois em memória.
const COLUNAS_REGISTRO_BACKUP = `id, consultor, loja, tipoOperacao, dataOperacao, fundoCaixa, valorEnvelope,
  valorFaturado, sangria, sangriaMotivo, observacoes, status, dataRetirada, retiradoPor,
  confirmadoPorApp, autorizadoPor, mensagemGerada, criadoEm, deletadoEm`;

async function gerarBackupCompleto() {
  const backup = {};
  for (const tabela of BACKUP_TABELAS) {
    const isRegistros = tabela === 'registros';
    const rows = await dbAllAsync(isRegistros ? `SELECT ${COLUNAS_REGISTRO_BACKUP} FROM ${tabela}` : `SELECT * FROM ${tabela}`);
    backup[tabela] = isRegistros
      ? rows.map(r => ({ ...r, fotoEnvelope: '[foto omitida do backup por e-mail — disponível no app]' }))
      : rows;
  }
  return backup;
}

async function enviarBackupMensalSilencioso() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) {
    console.warn('[Backup Mensal] SMTP não configurado — backup não enviado.');
    return { enviado: false, motivo: 'smtp_nao_configurado' };
  }

  const agora = new Date();
  const referencia = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}`;

  const jaEnviado = await dbGetAsync('SELECT valor FROM configuracoes WHERE chave = ?', ['ultimoBackupMensalEnviado']);
  if (jaEnviado && jaEnviado.valor === referencia) {
    return { enviado: false, motivo: 'ja_enviado_este_mes', referencia };
  }

  const backup = await gerarBackupCompleto();
  const resumo = Object.entries(backup).map(([tabela, rows]) => `${tabela}: ${rows.length}`).join('\n');

  const transporter = nodemailer.createTransport({
    host,
    port: parseInt(process.env.SMTP_PORT) || 465,
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user, pass }
  });

  const mesNome = agora.toLocaleString('pt-BR', { month: 'long', year: 'numeric' });

  await transporter.sendMail({
    from: `"Controle de Caixa Cacau Show" <${user}>`,
    to: BACKUP_EMAIL_DESTINO,
    subject: `📦 Backup Mensal Automático — Controle de Caixa (${mesNome})`,
    text: `Backup automático mensal gerado em ${agora.toLocaleString('pt-BR')}.\n\nRegistros incluídos:\n${resumo}\n\nO arquivo em anexo contém todos os dados em formato JSON.`,
    attachments: [
      {
        filename: `backup-controle-caixa-${referencia}.json`,
        content: JSON.stringify(backup, null, 2),
        contentType: 'application/json'
      }
    ]
  });

  await dbRunAsync(
    "INSERT INTO configuracoes (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = ?",
    ['ultimoBackupMensalEnviado', referencia, referencia]
  );

  console.log(`[Backup Mensal] Enviado com sucesso para ${BACKUP_EMAIL_DESTINO} (referência ${referencia}).`);
  return { enviado: true, referencia };
}

// Heartbeat leve para o cliente checar conectividade (webapp/app.js chama a
// cada 10s). Não toca no banco de propósito — antes disso o heartbeat batia
// em GET /api/config, que virou a query mais executada do sistema inteiro
// (83 mil chamadas registradas, a imensa maioria só pra saber se o servidor
// estava de pé).
app.get('/api/ping', (req, res) => res.sendStatus(200));

// Endpoint para servir a tabela de consulta de códigos de barras (Codbarra_Consulta.csv)
// Utilizado pelo app.js para montar os mapas de lookup CodBarra<->CodProduto
// Otimizado com leitura de arquivo assíncrona (Item 3 das Melhorias de I/O)
app.get('/api/codbarra-consulta', async (req, res) => {
  const csvPath = path.join(__dirname, 'Codbarra_Consulta.csv');
  try {
    const data = await fs.promises.readFile(csvPath, 'utf8');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.send(data);
  } catch (err) {
    console.error('[Codbarra] Erro ao ler Codbarra_Consulta.csv:', err.message);
    res.status(500).json({ error: 'Arquivo de consulta não encontrado.' });
  }
});

// Endpoint manual/opcional para forçar o backup mensal fora do agendamento
app.get('/api/cron/backup-mensal', async (req, res) => {
  if (process.env.CRON_SECRET) {
    const auth = req.headers['authorization'];
    const secretQuery = req.query.secret;
    const validHeader = segredoIgual(auth, `Bearer ${process.env.CRON_SECRET}`);
    const validQuery = segredoIgual(secretQuery, process.env.CRON_SECRET);
    if (!validHeader && !validQuery) {
      return res.status(401).json({ error: 'Não autorizado.' });
    }
  }
  try {
    const resultado = await enviarBackupMensalSilencioso();
    res.json(resultado);
  } catch (err) {
    console.error('[Backup Mensal] Erro ao gerar/enviar backup:', err);
    res.status(500).json({ error: err.message });
  }
});

// Via principal e automática: node-cron interno conferindo todo dia às 6h
if (require.main === module) {
  cron.schedule('0 6 * * *', () => {
    enviarBackupMensalSilencioso().catch(err => {
      console.error('[Backup Mensal] Erro na verificação diária:', err);
    });
  });
}

// Visão geral das 19h, com a mesma dedup diária.
async function dispararVisao19h() {
  const { marcarSeNovo } = require('./services/disparo-unico');
  const novo = await marcarSeNovo(`enviado:visao19h:${agoraBrasilMeta().data}`, 24 * 3600);
  if (!novo) return { enviado: false, motivo: 'ja_enviado_hoje' };
  enviarNotificacaoVisao19h();
  return { enviado: true };
}

// ==========================================================================
// PINGADOR EXTERNO (plano gratuito do Render)
// ==========================================================================
// A instância grátis do Render hiberna após ~15 minutos sem tráfego HTTP.
// Os cron.schedule internos acima (visão das 19h)
// simplesmente não disparam com o processo dormindo — não existe timer
// "acordando" a instância sozinho.
//
// A saída é este endpoint único, protegido por CRON_SECRET: um serviço
// externo gratuito (cron-job.org, UptimeRobot, GitHub Actions agendado...)
// bate aqui a cada ~10 minutos. Isso (a) mantém a instância acordada e
// (b) verifica o que está pendente e dispara. marcarSeNovo (em
// services/disparo-unico.js) garante que o mesmo disparo não seja enviado duas vezes, então pingar
// com frequência maior que o necessário é inofensivo — só custa uma consulta
// ao banco por chamada quando nada está pendente.
// ==========================================================================
app.get('/api/cron/ia-tick', async (req, res) => {
  if (process.env.CRON_SECRET) {
    const auth = req.headers['authorization'];
    const secretQuery = req.query.secret;
    const validHeader = segredoIgual(auth, `Bearer ${process.env.CRON_SECRET}`);
    const validQuery = segredoIgual(secretQuery, process.env.CRON_SECRET);
    if (!validHeader && !validQuery) {
      return res.status(401).json({ error: 'Não autorizado.' });
    }
  }

  const disparos = [];

  try {
    // Manutenção diária, fora da janela de horário. Aguardada: em serverless a
    // função pode ser congelada logo depois da resposta.
    const manutencao = await Promise.allSettled([apagarFotosAntigas(), processarFilaEmails()]);
    manutencao.filter(r => r.status === 'rejected')
      .forEach(r => console.error('[ia-tick] Falha na manutenção:', r.reason));

    const agora = agoraBrasilMeta();

    // Visão das 19h: janela 19:00–21:59 (depois disso o "acumulado às 19h"
    // seria enganoso).
    if (agora.minutosDoDia >= 19 * 60 && agora.minutosDoDia < 22 * 60) {
      const r = await dispararVisao19h();
      if (r.enviado) disparos.push({ tipo: 'visao19h', ...r });
    }

    res.json({ ok: true, disparos });
  } catch (err) {
    console.error('[ia-tick] Erro:', err);
    res.status(500).json({ error: err.message });
  }
});

// Inicializar banco de dados e iniciar servidor
initDb(() => {
  // Cron Job para Visão Geral Diária às 19:00 (Fuso horário do Brasil)
  cron.schedule('0 19 * * *', () => {
    console.log('[cron] Disparando notificação de visão geral diária (19h)...');
    dispararVisao19h().catch(err => console.error('[Visão 19h] Erro no job diário:', err));
  }, { timezone: 'America/Sao_Paulo' });

  if (require.main === module) {
    app.listen(PORT, () => {
      console.log(`Servidor rodando na porta ${PORT}`);
    });
  }
});

module.exports = app;
