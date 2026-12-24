// ==========================================================================
// Controle de Caixa
// Banco de dados centralizado via API. Fallback para LocalStorage se offline.
// ==========================================================================

// Escapa texto vindo do servidor antes de entrar em innerHTML. Nomes, observações
// e afins são digitados por usuários: sem isto, um registro com <script> roda
// no navegador de quem abrir a tela.
function escapeHtml(valor) {
  return String(valor ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let API_BASE = window.location.protocol === "file:"
  ? "http://localhost:5000/api"
  : "/api";
const AUTH_TOKEN_KEY = "cacaushow_auth_token";
const STORAGE_KEY = "cacaushow_controle_caixa_v1";
const USER_KEY = "cacaushow_current_user";
const PIN_KEY = "cacaushow_pins_v1";
const CONFIG_KEY = "cacaushow_config";
const THEME_KEY = "cacaushow_theme";
// Token de sessão do servidor (emitido em /auth/verify e /auth/sso). Vai como Bearer em
// toda chamada à própria API; sem ele o servidor responde 401 a quase tudo e o
// app pede o PIN de novo (ver aoRejeitarSessao).
(function instalarTokenNaApi() {
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = function (input, init) {
    let daApi = false;
    let url = "";
    let token = null;
    try {
      url = typeof input === "string" ? input : (input && input.url) || "";
      daApi = url.startsWith(API_BASE);
      token = localStorage.getItem(AUTH_TOKEN_KEY);
      if (token && daApi) {
        const headers = new Headers((init && init.headers) || (typeof input !== "string" && input.headers) || {});
        if (!headers.has("Authorization")) headers.set("Authorization", "Bearer " + token);
        init = { ...(init || {}), headers };
      }
    } catch (_e) { /* sem token: segue como antes */ }
    const pedido = fetchOriginal(input, init);
    if (!daApi || url.startsWith(API_BASE + "/auth/")) return pedido;
    return pedido.then(async res => {
      if (res.status !== 401) return res;
      // Resposta atrasada de um token já trocado não derruba a sessão nova.
      if (localStorage.getItem(AUTH_TOKEN_KEY) !== token) return res;
      // Em "autorizar retirada", 401 também quer dizer PIN digitado errado.
      if (/\/autorizar(\?|$)/.test(url)) {
        const corpo = await res.clone().json().catch(() => ({}));
        if (/PIN/.test(corpo.error || "")) return res;
      }
      aoRejeitarSessao();
      return res;
    });
  };
})();
function guardarTokenSessao(token) {
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
  } catch (_e) { /* storage indisponível: o app funciona, só sem as rotas de owner */ }
}
function limparTokenSessao() {
  try { localStorage.removeItem(AUTH_TOKEN_KEY); } catch (_e) {}
}
function temTokenSessao() {
  try { return !!localStorage.getItem(AUTH_TOKEN_KEY); } catch (_e) { return false; }
}

// O servidor recusou a sessão (401). Pede o PIN uma vez só; nada é descartado:
// fila offline, contagem pendente, rascunhos de NF-e e de formulário ficam, e
// são reenviados depois de entrar.
let sessaoRecusada = false;
function aoRejeitarSessao() {
  if (!currentUser || sessaoRecusada) return;
  sessaoRecusada = true;
  // Se o app ainda não abriu, renderApp()/entrarNoApp() mostram a tela de PIN.
  if (dadosCarregados && loginOverlay.classList.contains("hidden")) pedirPinDeNovo();
}

function pedirPinDeNovo() {
  const overlay = document.getElementById("session-overlay");
  overlay.style.zIndex = "100000"; // acima de qualquer modal aberto
  overlay.querySelector("#session-title").textContent = "Entre novamente";
  overlay.querySelector(".modal-sub").textContent = `${currentUser.nome}, digite seu PIN para continuar. O que não foi enviado está salvo neste aparelho.`;
  lockSession();
}

// Some com o pedido de PIN e devolve o texto da pausa por inatividade.
function fecharPedidoDePin() {
  sessaoRecusada = false;
  const overlay = document.getElementById("session-overlay");
  overlay.classList.add("hidden");
  overlay.style.zIndex = "";
  overlay.querySelector("#session-title").textContent = "Sessão pausada";
  overlay.querySelector(".modal-sub").textContent = "Você ficou inativo(a). Digite seu PIN para continuar.";
}
const RISCO_DIAS = 2; // envelope aguardando retirada por mais de N dias = alerta

// O localStorage é só espelho da API (fonte da verdade). Estourar a quota (~5MB,
// geralmente por fotos base64 em fotoEnvelope) nunca pode derrubar o fluxo.
function salvarCacheLocal(key, lista) {
  try { localStorage.setItem(key, JSON.stringify(lista)); return true; } catch (_e) {}
  try {
    const leve = lista.map(r => (r && typeof r.fotoEnvelope === "string" && r.fotoEnvelope.length > 2000) ? { ...r, fotoEnvelope: "" } : r);
    localStorage.setItem(key, JSON.stringify(leve));
    return true;
  } catch (_e) {}
  try { localStorage.removeItem(key); } catch (_e) {}
  console.warn("localStorage cheio: cache local de " + key + " descartado (dados seguem na API).");
  return false;
}
let sessionTimeoutMs = 30 * 60 * 1000; // 30 minutos por padrão (carregado dinamicamente do config)

const LOJAS = ["Marambaia", "Icoaraci", "Venda Direta"];

// --- IDENTIDADE VISUAL DAS OPERAÇÕES ---
// Mário Covas foi desativada: permanece aqui (e em OPERACOES_ALIASES /
// RETIRADA_CUTOFFS) só para registros históricos continuarem com emoji/cor.
// Emoji e cor fixos por operação, usados em
// selects, filtros, cards e badges para dar ao operador uma referência
// visual imediata de qual operação ele está alimentando/filtrando.
const OPERACOES_INFO = {
  "Marambaia": { emoji: "🟣", cor: "#8b5cf6" },
  "Icoaraci": { emoji: "🔵", cor: "#3b82f6" },
  "Mário Covas": { emoji: "🟢", cor: "#22c55e" },
  "Venda Direta": { emoji: "🟠", cor: "#f97316" }
};

// Apelidos/códigos usados em outros módulos (RH, NF-e, Ponto) para as
// mesmas operações acima.
const OPERACOES_ALIASES = {
  "9175": "Marambaia",
  "4304": "Icoaraci",
  "9201": "Mário Covas"
};

// Unidades do módulo FaçaAmigos (removido) ainda podem existir na config salva
// no servidor: não deixam a config trazê-las de volta.
function descartarOperacoesRemovidas() {
  ["Grão Pará", "ParqueShopping", "Parque Circuito"].forEach(nome => {
    delete LOJAS_GEOLOC[nome];
    delete OPERACOES_CONFIG[nome];
    delete WHATSAPP_GRUPOS[nome];
  });
}

function opKey(nome) {
  if (!nome) return null;
  if (OPERACOES_INFO[nome]) return nome;
  if (OPERACOES_ALIASES[nome]) return OPERACOES_ALIASES[nome];
  return null;
}
function opEmoji(nome) {
  const k = opKey(nome);
  return k ? OPERACOES_INFO[k].emoji : "📍";
}
function opCor(nome) {
  const k = opKey(nome);
  return k ? OPERACOES_INFO[k].cor : "#9ca3af";
}
function opLabel(nome) {
  return nome ? `${opEmoji(nome)} ${nome}` : nome;
}
// Badge colorido (emoji + nome) para uso em células de tabela.
function opChip(nome) {
  if (!nome) return "";
  return `<span class="op-chip" style="--op-cor:${opCor(nome)}">${opEmoji(nome)} ${nome}</span>`;
}
// Aplica a cor da operação selecionada como borda esquerda do <select>.
function aplicarCorOperacaoSelect(select) {
  if (!select) return;
  select.classList.add("op-select");
  select.style.setProperty("--op-select-cor", select.value ? opCor(select.value) : "var(--border)");
}

// Liga a borda colorida por operação aos selects de loja/filtro sempre
// presentes no DOM (os demais — Ponto, Meta Hora a Hora — são tratados em
// seus próprios inicializadores, pois só existem quando a aba é aberta).
function inicializarCorOperacaoSelects() {
  [
    "loja",
    "filtro-loja-pendentes", "filtro-loja-hist",
    "metas-loja-selector", "auditoria-store-filter"
  ].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    aplicarCorOperacaoSelect(el);
    el.addEventListener("change", () => aplicarCorOperacaoSelect(el));
  });
}

// --- CONFIGURAÇÃO MANUAL DOS GRUPOS DE WHATSAPP ---
// Cole aqui o link de convite do grupo do WhatsApp de cada loja.
// Para extrair o link de convite:
// 1. No WhatsApp, abra o grupo da loja correspondente.
// 2. Clique no nome do grupo no topo para abrir os dados do grupo.
// 3. Clique em "Convidar via link" (ou "Invite via link").
// 4. Copiar link (ex: https://chat.whatsapp.com/...) e cole abaixo dentro das aspas.
let WHATSAPP_GRUPOS = {
  "Marambaia": "https://chat.whatsapp.com/HMdUcq1xcoEHj0Z5TUSX7I",
  "Icoaraci": "https://chat.whatsapp.com/Jc5ORUEzXNH5TNYfTZSKsp",
  "Venda Direta": "https://chat.whatsapp.com/F8YcLG5nVOtIxjLltT3Tn4"
};


// Localização (GPS) de cada operação — usada no geofencing do Ponto Eletrônico.
// Declarado aqui (e não perto do resto do módulo de Ponto, mais abaixo no arquivo)
// porque carregarConfiguracoes() mescla os valores salvos nele logo no carregamento
// da página, antes de qualquer outro código do módulo de Ponto rodar.
const LOJAS_GEOLOC = {
  "Marambaia": { lat: -1.4116, lng: -48.4418 },
  "Icoaraci": { lat: -1.3039, lng: -48.4878 }
};

// Horário de funcionamento e meta diária de vendas por operação. Preenchido/editado
// em Configurações (Líder de Operações/Owner); usado no geofencing do Ponto e no
// cálculo do Meta Hora a Hora.
const OPERACOES_CONFIG = {
  "Marambaia": { abertura: "09:00", fechamento: "22:00" },
  "Icoaraci": { abertura: "09:00", fechamento: "22:00" }
};


// Raio de tolerância (metros) da cerca virtual do Ponto. Editável em
// Configurações (Líder de Operações/Owner); mesclado por carregarConfiguracoes()/
// inicializarDados() como os objetos acima.
let GEOFENCE_RAIO_METROS = 50;

// Biometria facial do Registro de Ponto (face-api.js).
const FACE_DETECTION_MIN_CONFIDENCE = 0.85; // confiança mínima do detector p/ considerar que há um rosto nítido
const FACE_MATCH_MAX_DISTANCE = 0.5;        // distância euclidiana máx. entre embeddings p/ considerar "mesma pessoa"

// Perfis de acesso:
// consultora            -> só "Novo Registro"
// consultora_dashboard   -> "Novo Registro" + "Dashboard de Envelopes"
// owner                  -> tudo (Registro, Dashboard, Histórico, Mensal)
let USERS = [
  { nome: "Alexandra", role: "consultora_dashboard" },
  { nome: "Janine", role: "consultora" },
  { nome: "Isabella", role: "owner" },
  { nome: "Bruno", role: "owner" },
];

const TABS_POR_ROLE = {
  consultora: ["hoje", "registro", "conferencia-nfe", "inventario-estoque", "meta-hora-hora", "controle-ponto", "avisos", "configuracoes"],
  consultora_dashboard: ["registro", "dashboard", "historico", "importacoes", "importar-meta", "conferencia-nfe", "inventario-estoque", "meta-hora-hora", "controle-ponto", "avisos", "configuracoes"],
  // "controle-ponto" entrou aqui junto com o fim dos módulos de topo: o Owner
  // alcançava o Ponto pelo card "Controle de Ponto" da tela de seleção, que
  // liberava a aba independente de TABS_POR_ROLE. Sem esse card, a permissão
  // precisa estar na lista do perfil — é ele quem usa o painel admin do Ponto
  // (Resumo/Atestado/Relatório).
  owner: ["registro", "dashboard", "historico", "mensal", "auditoria", "colaboradores", "importacoes", "importar-meta", "conferencia-nfe", "inventario-estoque", "meta-hora-hora", "controle-ponto", "avisos", "configuracoes"],
};

const QUICK_MENU_POR_ROLE = {
  consultora: [
    { tab: "hoje", icon: "fa-bullseye", label: "Hoje", curto: "Hoje" },
    { tab: "registro", icon: "fa-box-open", label: "Registrar Caixa", curto: "Caixa" },
    { tab: "conferencia-nfe", icon: "fa-file-lines", label: "Conferência NF-e", curto: "NF-e" },
    { tab: "inventario-estoque", icon: "fa-barcode", label: "Inventário", curto: "Inventário" },
    { tab: "avisos", icon: "fa-bell", label: "Avisos", curto: "Avisos" },
  ],
  consultora_dashboard: [
    { tab: "meta-hora-hora", icon: "fa-clock", label: "Metas Hora a Hora", curto: "Hora a hora" },
    { tab: "importar-meta", icon: "fa-bullseye", label: "Metas do Dia", curto: "Metas" },
    { tab: "inventario-estoque", icon: "fa-barcode", label: "Inventário", curto: "Inventário" },
    { tab: "dashboard", icon: "fa-chart-column", label: "Dashboard", curto: "Painel" },
    { tab: "avisos", icon: "fa-bell", label: "Avisos", curto: "Avisos" },
    { tab: "registro", icon: "fa-box-open", label: "Registrar Caixa", curto: "Caixa" },
    { tab: "conferencia-nfe", icon: "fa-file-lines", label: "Conferência NF-e", curto: "NF-e" },
    { tab: "controle-ponto", icon: "fa-clock-rotate-left", label: "Bater Ponto", curto: "Ponto" },
    { tab: "historico", icon: "fa-receipt", label: "Histórico", curto: "Histórico" },
    { tab: "importacoes", icon: "fa-file-import", label: "Importações", curto: "Importar" },
  ],
  owner: [
    { tab: "dashboard", icon: "fa-chart-column", label: "Dashboard", curto: "Painel" },
    { tab: "dashboard", scrollTo: "envelopes-pendentes-secao", icon: "fa-box-open", label: "Envelopes (retirada)", curto: "Envelopes" },
    { tab: "inventario-estoque", icon: "fa-barcode", label: "Inventário", curto: "Inventário" },
    { tab: "meta-hora-hora", icon: "fa-clock", label: "Metas Hora a Hora", curto: "Hora a hora" },
    { tab: "avisos", icon: "fa-bell", label: "Avisos", curto: "Avisos" },
  ],
};

// Mapeamento de perfis para as preferências de notificação
const ROLE_NOTIF_MAP = {
  "consultora": "colab",
  "consultora_dashboard": "lider",
  "owner": "owner"
};

// Notificação por tipo e perfil (default: tudo ativado via Email)
const DEFAULT_NOTIF_PREFS = {
  "envelopes": { colab: true, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "inv-inicio": { colab: true, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "inv-fim": { colab: true, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "nfe": { colab: true, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "divergencia": { colab: true, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "meta-lembrete": { colab: true, lider: false, owner: false, colab_ch: "push", lider_ch: "email", owner_ch: "email" },
  "meta-atraso": { colab: false, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "fechamento": { colab: false, lider: true, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "email" },
  "abertura": { colab: false, lider: true, owner: true, colab_ch: "email", lider_ch: "push", owner_ch: "push" },
  "visao-19h": { colab: false, lider: true, owner: true, colab_ch: "email", lider_ch: "push", owner_ch: "push" },
  "nfe-pendente": { colab: false, lider: false, owner: true, colab_ch: "email", lider_ch: "email", owner_ch: "push" },
};
const NOTIF_PREFS_KEY = "cacaushow_notif_prefs_v1";
// Chave mestra de notificações de eventos (email + push). Default: ativada.
const NOTIF_MASTER_KEY = "cacaushow_notif_master_v1";

function notifMasterFromValue(valor) {
  if (valor == null || valor === "") return true;
  const v = String(valor).trim().toLowerCase();
  return v !== "0" && v !== "false";
}

function loadNotifMasterEnabled() {
  return notifMasterFromValue(localStorage.getItem(NOTIF_MASTER_KEY));
}

// ==========================================================================
// UI Helpers (Toast, Loading, Modal, Session)
// ==========================================================================
function showToast(mensagem, tipo = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const toast = document.createElement("div");
  toast.className = `toast ${tipo}`;

  let icon = '<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-info"></use></svg>';
  if (tipo === "sucesso") icon = '<svg class="ico-svg" style="color: var(--green);" aria-hidden="true"><use href="#ico-circle-check"></use></svg>';
  if (tipo === "erro") icon = '<svg class="ico-svg" style="color: var(--red);" aria-hidden="true"><use href="#ico-circle-xmark"></use></svg>';

  toast.innerHTML = `<span>${icon}</span> <span>${mensagem}</span>`;
  container.appendChild(toast);

  // Animate in
  requestAnimationFrame(() => toast.classList.add("show"));

  // Remove after 3.5s
  setTimeout(() => {
    toast.classList.remove("show");
    setTimeout(() => toast.remove(), 400);
  }, 3500);
}

// --- Modal de confirmação customizado (substitui alert/confirm nativos) ---
let _confirmResolve = null;

/**
 * Exibe um modal de alerta estilizado (substitui window.alert).
 * @param {string} mensagem - Texto a exibir.
 * @param {object} opts - {icon, title, btnText, btnClass}
 */
function showModal(mensagem, opts = {}) {
  const icon = opts.icon || "ℹ️";
  const title = opts.title || "Aviso";
  const btnText = opts.btnText || "OK";
  const btnClass = opts.btnClass || "";

  const overlay = document.getElementById("modal-confirm");
  document.getElementById("confirm-icon").textContent = icon;
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-body").textContent = mensagem;

  const okBtn = document.getElementById("confirm-ok");
  const cancelBtn = document.getElementById("confirm-cancel");

  okBtn.textContent = btnText;
  okBtn.className = "btn-primary " + btnClass;
  cancelBtn.classList.add("hidden");

  overlay.classList.remove("hidden");
  okBtn.focus();

  return new Promise(resolve => {
    _confirmResolve = resolve;
    okBtn.onclick = () => { overlay.classList.add("hidden"); cancelBtn.classList.remove("hidden"); resolve(true); };
  });
}

/**
 * Exibe um modal de confirmação estilizado (substitui window.confirm).
 * @param {string} mensagem - Texto da pergunta.
 * @param {object} opts - {icon, title, confirmText, cancelText, confirmClass}
 * @returns {Promise<boolean>}
 */
function showConfirm(mensagem, opts = {}) {
  const icon = opts.icon || "⚠️";
  const title = opts.title || "Confirmação";
  const confirmText = opts.confirmText || "Confirmar";
  const cancelText = opts.cancelText || "Cancelar";
  const confirmClass = opts.confirmClass || "";

  const overlay = document.getElementById("modal-confirm");
  document.getElementById("confirm-icon").textContent = icon;
  document.getElementById("confirm-title").textContent = title;
  document.getElementById("confirm-body").textContent = mensagem;

  const okBtn = document.getElementById("confirm-ok");
  const cancelBtn = document.getElementById("confirm-cancel");

  okBtn.textContent = confirmText;
  okBtn.className = "btn-primary " + confirmClass;
  cancelBtn.textContent = cancelText;
  cancelBtn.classList.remove("hidden");

  overlay.classList.remove("hidden");
  cancelBtn.focus();

  return new Promise(resolve => {
    _confirmResolve = resolve;
    okBtn.onclick = () => { overlay.classList.add("hidden"); resolve(true); };
    cancelBtn.onclick = () => { overlay.classList.add("hidden"); resolve(false); };
  });
}

// --- Animação de contagem nos valores monetários ---
function animateValue(element, targetValue, duration = 600) {
  const start = parseFloat(element.dataset.currentValue || "0");
  const diff = targetValue - start;
  if (Math.abs(diff) < 0.01) { element.textContent = formatBRL(targetValue); return; }

  element.classList.add("valor-animado", "counting");
  const startTime = performance.now();

  function step(now) {
    const elapsed = now - startTime;
    const progress = Math.min(elapsed / duration, 1);
    // easeOutQuart
    const eased = 1 - Math.pow(1 - progress, 4);
    const current = start + diff * eased;
    element.textContent = formatBRL(current);
    if (progress < 1) {
      requestAnimationFrame(step);
    } else {
      element.textContent = formatBRL(targetValue);
      element.dataset.currentValue = targetValue;
      element.classList.remove("counting");
    }
  }
  requestAnimationFrame(step);
}

// --- Skeleton Loading para Dashboard ---
function renderSkeletonCards(containerId, count = 4) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = "";
  for (let i = 0; i < count; i++) {
    const card = document.createElement("div");
    card.className = "loja-card skeleton-card";
    card.innerHTML = `
      <div class="skeleton skeleton-title"></div>
      <div class="skeleton skeleton-value"></div>
      <div class="skeleton skeleton-line medium"></div>
    `;
    container.appendChild(card);
  }
}

function setLoading(btnId, isLoading) {
  const btn = document.getElementById(btnId) || btnId;
  if (!btn) return;
  if (isLoading) {
    btn.classList.add("btn-loading");
    btn.disabled = true;
  } else {
    btn.classList.remove("btn-loading");
    btn.disabled = false;
  }
}

function formatarMoedaInput(e) {
  let value = e.target.value.replace(/\D/g, "");
  if (!value) {
    e.target.value = "";
    return;
  }
  value = (parseInt(value, 10) / 100).toFixed(2);
  value = value.replace(".", ",");
  value = value.replace(/(\d)(?=(\d{3})+(?!\d))/g, "$1.");
  e.target.value = "R$ " + value;
  // Dispara evento de change para que a validação/autosave em tempo real rode
  e.target.dispatchEvent(new Event("change", { bubbles: true }));
}

function parseMoeda(str) {
  if (!str) return 0;
  if (typeof str === "number") return str;
  const clean = str.replace(/[^0-9,-]/g, "");
  if (!clean) return 0;
  return parseFloat(clean.replace(/\./g, "").replace(",", "."));
}

document.getElementById("fundo-caixa").addEventListener("input", formatarMoedaInput);
document.getElementById("valor-envelope").addEventListener("input", formatarMoedaInput);

// --- Rascunho / Autosave dos formulários no localStorage ---
function salvarRascunhosForm() {
  const rascunhoCaixa = {
    consultor: document.getElementById("consultor").value,
    loja: document.getElementById("loja").value,
    dataOperacao: document.getElementById("data-operacao").value,
    tipoOperacao: tipoOperacaoSelecionado,
    fundoCaixa: document.getElementById("fundo-caixa").value,
    valorEnvelope: document.getElementById("valor-envelope").value,
    observacoes: document.getElementById("observacoes").value
  };
  localStorage.setItem("rascunho_registro_caixa", JSON.stringify(rascunhoCaixa));
}


function restaurarRascunhosForm() {
  try {
    const rawCaixa = localStorage.getItem("rascunho_registro_caixa");
    if (rawCaixa) {
      const data = JSON.parse(rawCaixa);
      if (data.consultor) document.getElementById("consultor").value = data.consultor;
      if (data.loja) document.getElementById("loja").value = data.loja;
      if (data.dataOperacao) document.getElementById("data-operacao").value = data.dataOperacao;
      if (data.tipoOperacao) {
        tipoOperacaoSelecionado = data.tipoOperacao;
        document.querySelectorAll("#tipo-operacao .seg-btn").forEach(b => {
          b.classList.toggle("active", b.dataset.value === tipoOperacaoSelecionado);
        });
        atualizarCamposPorOperacao();
      }
      if (data.fundoCaixa) document.getElementById("fundo-caixa").value = data.fundoCaixa;
      if (data.valorEnvelope) document.getElementById("valor-envelope").value = data.valorEnvelope;
      if (data.observacoes) document.getElementById("observacoes").value = data.observacoes;
    }
  } catch (e) {
    console.error("Erro ao restaurar rascunho Caixa:", e);
  }
}

function inicializarAutosaveForm() {
  const fieldsCaixa = ["consultor", "loja", "data-operacao", "fundo-caixa", "valor-envelope", "observacoes"];
  fieldsCaixa.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", salvarRascunhosForm);
      el.addEventListener("change", salvarRascunhosForm);
    }
  });

  // Salvar rascunho ao selecionar operação
  document.querySelectorAll("#tipo-operacao .seg-btn").forEach(btn => {
    btn.addEventListener("click", salvarRascunhosForm);
  });
}

// --- Pré-seleção Baseada em Horário para Abertura/Fechamento ---
function preselecionarOperacaoPorHorario() {
  const hour = new Date().getHours();
  const operacaoSugerida = hour < 13 ? "Abertura" : "Fechamento";

  const rascunhoCaixa = localStorage.getItem("rascunho_registro_caixa");
  if (!rascunhoCaixa) {
    const btnCacau = document.querySelector(`#tipo-operacao .seg-btn[data-value="${operacaoSugerida}"]`);
    if (btnCacau) {
      document.querySelectorAll("#tipo-operacao .seg-btn").forEach(b => b.classList.remove("active"));
      btnCacau.classList.add("active");
      tipoOperacaoSelecionado = operacaoSugerida;
      atualizarCamposPorOperacao();
    }
  }
}

// --- Limpeza Visual e Comportamento dos Erros Inline ---
function limparErrosInline(prefix = "") {
  const ids = ["consultor", "loja", "tipo-operacao", "data-operacao", "fundo-caixa", "valor-envelope", "foto-envelope"];
  ids.forEach(id => {
    const fullId = prefix ? `${prefix}-${id}` : id;
    const el = document.getElementById(fullId);
    if (el) el.classList.remove("input-error");
    const errEl = document.getElementById(`${fullId}-error`);
    if (errEl) errEl.classList.add("hidden");
  });
}

function registrarLimparErroAoDigitar() {
  const ids = ["consultor", "loja", "tipo-operacao", "data-operacao", "fundo-caixa", "valor-envelope", "foto-envelope"];
  ids.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      const handler = () => {
        el.classList.remove("input-error");
        const errEl = document.getElementById(`${id}-error`);
        if (errEl) errEl.classList.add("hidden");
      };
      el.addEventListener("input", handler);
      el.addEventListener("change", handler);
    }
  });
  document.querySelectorAll("#tipo-operacao .seg-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.getElementById("tipo-operacao").classList.remove("input-error");
      const err = document.getElementById("tipo-operacao-error");
      if (err) err.classList.add("hidden");
    });
  });
}

// Só essas pessoas podem confirmar a retirada física do dinheiro.
// Alexandra (Líder de Operações) precisa de autorização (PIN) de Bruno ou Isabella.
const RETIRADA_PERMITIDA = ["Bruno", "Isabella", "Alexandra"];
// Quem propõe a retirada mas não pode confirmar sozinha: em vez de digitar o
// PIN de Bruno/Isabella (que ela não sabe), a retirada vira uma solicitação
// que abre um modal de autorização sozinho na tela dos owners.
const LIDERES_QUE_PRECISAM_AUTORIZACAO = ["Alexandra"];

// Perfis que podem manter a sessão salva e entrar direto no menu principal
// ao reabrir o app. Todos os demais (consultora) têm que
// digitar o PIN sempre — a sessão salva só serve para pular a etapa de
// "Quem é você?" e já cair direto na tela de PIN com o nome preenchido.
const PERFIS_ENTRADA_DIRETA = ["owner", "consultora_dashboard"];

let API_ONLINE = false;
let registros = [];

/* Janela de carregamento (egress): na abertura o app baixa só os últimos
   JANELA_REGISTROS_DIAS dias (+ envelopes ainda aguardando retirada, que o
   servidor sempre inclui). Telas que precisam de histórico antigo (mensal,
   histórico com busca/arquivados, exportação CSV) chamam
   garantirHistoricoCompleto(), que baixa a lista inteira uma única vez. */
const JANELA_REGISTROS_DIAS = 120;
let historicoCompleto = false;
let _historicoCompletoPromise = null;

function desdeJanelaRegistros() {
  const d = new Date();
  d.setDate(d.getDate() - JANELA_REGISTROS_DIAS);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Mês "YYYY-MM" cai antes da janela já carregada?
function mesForaDaJanela(mesYYYYMM) {
  if (historicoCompleto || !mesYYYYMM) return false;
  return `${mesYYYYMM}-31` < desdeJanelaRegistros();
}

function garantirHistoricoCompleto() {
  if (historicoCompleto) return Promise.resolve(false);
  if (!API_ONLINE) return Promise.resolve(false);
  if (_historicoCompletoPromise) return _historicoCompletoPromise;
  _historicoCompletoPromise = fetch(`${API_BASE}/registros`).then(r => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }).then(reg => {
    if (Array.isArray(reg)) { registros = reg; salvarCacheLocal(STORAGE_KEY, registros); }
    historicoCompleto = true;
    return true;
  }).catch(e => {
    console.error("Falha ao carregar histórico completo:", e);
    return false;
  }).finally(() => { _historicoCompletoPromise = null; });
  return _historicoCompletoPromise;
}
let pins = {};
let config = { linkGrupo: "" };
let currentUser = carregarJSON(USER_KEY, null);
if (currentUser && currentUser.role === "consultora_fa") {
  currentUser = null;
  localStorage.removeItem(USER_KEY);
}

let tipoOperacaoSelecionado = null;
let fotoDataUrl = null;
let retiradaAlvoId = null;

// Envelopes marcados para retirada em lote. Precisa viver fora de
// renderDashboard() — cada toggle de checkbox chama a
// própria função de novo, e um `let` local seria recriado vazio a cada render,
// perdendo a seleção antes do usuário conseguir marcar mais de um envelope.
let selecionadosPendentes = new Set();

function carregarJSON(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch (_e) {
    return fallback;
  }
}

// --- Detecção do Status de Rede / Conectividade do Servidor ---
const offlineBanner = document.getElementById("offline-banner");

async function checkApiConnection() {
  // Os fallbacks de localhost só fazem sentido quando o próprio app está sendo
  // aberto localmente (arquivo ou servidor de desenvolvimento). Num domínio
  // hospedado (Render, etc.) o navegador bloqueia a tentativa por política de
  // acesso ao "loopback address space" e enche o console de erro de CORS.
  const ehAmbienteLocal = window.location.protocol === "file:" ||
    ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);

  const endpoints = ehAmbienteLocal
    ? [API_BASE, "http://localhost:5000/api", "http://127.0.0.1:5000/api"]
    : [API_BASE];

  // /ping é um heartbeat leve (não toca no banco) — só pra checar se o
  // servidor está de pé. Os dados de config de verdade são carregados
  // uma vez em inicializarDados(), via /config.
  const tentarPing = async (ep, timeoutMs) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${ep}/ping`, { method: "GET", signal: controller.signal });
      return !!(res && res.ok);
    } finally {
      clearTimeout(timeoutId);
    }
  };

  for (const ep of endpoints) {
    // Timeout generoso (8s) com uma segunda tentativa antes de desistir do
    // endpoint: em rede móvel a latência é maior e uma única falha passageira
    // não pode derrubar o status "online" e disparar o alerta de servidor
    // indisponível bem na hora em que a colaboradora está fazendo a abertura.
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      try {
        if (await tentarPing(ep, 8000)) {
          if (!API_ONLINE) console.log(`API Backend conectada via ${ep}!`);
          API_BASE = ep;
          API_ONLINE = true;
          offlineBanner.style.display = "none";
          offlineBanner.classList.remove("server-down");
          return true;
        }
      } catch (e) {
        // Tentar de novo (ou o próximo endpoint)
      }
    }
  }

  if (API_ONLINE || offlineBanner.style.display !== "block") {
    console.warn("API Backend offline. Executando modo offline com armazenamento local.");
  }
  API_ONLINE = false;
  
  if (!navigator.onLine) {
    offlineBanner.classList.remove("server-down");
    offlineBanner.innerHTML = '<svg class="ico-svg" aria-hidden="true"><use href="#ico-wifi-slash"></use></svg> Sem conexão com a internet. O app está rodando offline e sincronizará quando a rede voltar.';
  } else {
    offlineBanner.classList.add("server-down");
    offlineBanner.innerHTML = '<svg class="ico-svg" aria-hidden="true"><use href="#ico-triangle-exclamation"></use></svg> Alerta: Servidor indisponível. Algumas funções podem falhar. Entre em contato com o suporte.';
  }
  
  offlineBanner.style.display = "block";
  return false;
}

const defaultNotifRules = {
  envelopes: { colab: false, lider: true, owner: true },
  inventario_inicio: { colab: false, lider: true, owner: true },
  inventario_conclusao: { colab: false, lider: true, owner: true },
  conferencia_nfe: { colab: false, lider: true, owner: true },
  divergencia_caixa: { colab: false, lider: true, owner: true },
  meta_lembrete: { colab: true, lider: false, owner: false },
  meta_atraso: { colab: false, lider: true, owner: true }
};

function getDestinatariosNotificacao(tipo) {
  // Mapeamento de tipo de notificação para chave nas preferências
  const notifTypeMap = {
    'conferencia_nfe': 'nfe',
    'inventario_inicio': 'inv-inicio',
    'inventario_fim': 'inv-fim',
    'envelopes': 'envelopes',
    'divergencia': 'divergencia',
    'meta_lembrete': 'meta-lembrete',
    'meta_atraso': 'meta-atraso',
    'fechamento_caixa': 'fechamento'
  };

  const prefKey = notifTypeMap[tipo] || tipo;
  const prefs = loadNotificationPrefs();
  let typeRules = prefs[prefKey] || { colab: false, lider: true, owner: true };

  // Lembrete de lançamento da Meta Hora a Hora: só a operadora da loja, mesmo
  // que uma preferência antiga tenha ficado salva com Líder/Owner marcados.
  // Mesma regra aplicada no servidor (config/notifications.js).
  if (prefKey === "meta-lembrete") {
    typeRules = Object.assign({}, typeRules, { colab: true, lider: false, owner: false });
  }

  const rolesPermitidos = [];
  if (typeRules.colab) {
    rolesPermitidos.push('consultora');
  }
  if (typeRules.lider) {
    rolesPermitidos.push('consultora_dashboard');
  }
  if (typeRules.owner) {
    rolesPermitidos.push('owner');
  }

  return USERS.filter(u => rolesPermitidos.includes(u.role)).map(u => u.nome);
}

// --- Sincronização Inicial ---
// Entrada pelo Hub de Gestão (gestao.institutofacaamigos.com.br): o hub abre
// esta página com #sso=<ticket> (HMAC, 60s, uso único — ver POST /api/auth/sso).
// O servidor confere o ticket e devolve o nome; daqui em diante é igual a um
// login por PIN de Owner (sessão salva, renderApp entra direto).
let mensagemEntradaHub = "";
async function consumirTicketHubGestao() {
  const m = window.location.hash.match(/^#sso=([^&]+)/);
  if (!m) return;
  history.replaceState(null, "", window.location.pathname + window.location.search);
  try {
    const res = await fetch(`${API_BASE}/auth/sso`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket: decodeURIComponent(m[1]) })
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok || !result.usuario) {
      console.error("Entrada pelo Hub de Gestão recusada:", result.error || res.status);
      mensagemEntradaHub = result.error || "Não foi possível entrar pelo Hub de Gestão.";
      return;
    }
    const user = USERS.find(u => u.nome.toLowerCase() === String(result.usuario).toLowerCase());
    if (!user) return;
    guardarTokenSessao(result.token);
    // Um 401 de chamada feita antes do ticket (token antigo) não vale para a sessão nova.
    sessaoRecusada = false;
    currentUser = user;
    localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
    localStorage.setItem("ultimo_usuario_login", user.nome);
  } catch (e) {
    console.error("Entrada pelo Hub de Gestão falhou:", e);
  }
}

// Hub reaproveitando uma aba já aberta: só o #sso= muda, então recarrega para consumir o ticket.
window.addEventListener("hashchange", () => {
  if (window.location.hash.startsWith("#sso=")) window.location.reload();
});

// Antes do login só vem o que é público (quem tem PIN e a lista de nomes).
async function inicializarDados() {
  await checkApiConnection();
  carregarDadosLocais();

  if (API_ONLINE) {
    try {
      // GET /api/pins agora retorna apenas quais usuários têm PIN (sem os PINs reais)
      const resPins = await fetch(`${API_BASE}/pins`);
      if (resPins.ok) {
        const pinsMap = await resPins.json();
        // Marcar quais usuários têm PIN configurado
        Object.keys(pinsMap).forEach(u => { pins[u] = pins[u] || '****'; });
        // Manter pins locais para fallback offline
        if (Object.keys(pins).length) localStorage.setItem(PIN_KEY, JSON.stringify(pins));
      }
    } catch (e) {
      console.error("Erro ao puxar dados da API:", e);
    }
  }
  await carregarColaboradores();

  await consumirTicketHubGestao();
  // Entrada direta (Owner/Líder) com token salvo: lê os dados antes de abrir.
  // Token vencido responde 401 e renderApp() manda para a tela de PIN.
  if (currentUser && PERFIS_ENTRADA_DIRETA.includes(currentUser.role) && temTokenSessao()) {
    await carregarDadosDaSessao();
  }
  renderApp();
  if (mensagemEntradaHub) showToast(mensagemEntradaHub, "erro");
  if (!API_ONLINE) aposCargaInicial(); // agenda o reenvio quando a conexão voltar
  // Sinaliza que a carga inicial terminou — DOMContentLoaded vai renderizar
  window._nfsServerLoaded = true;
}

function aplicarConfigDoServidor(dados) {
  config = dados;
  if (!config.linkGrupo) config.linkGrupo = "";

  // Sincronizar preferências de notificação do servidor para local
  if (config.notificacoes_config) {
    try {
      const serverPrefs = JSON.parse(config.notificacoes_config);
      localStorage.setItem(NOTIF_PREFS_KEY, JSON.stringify(serverPrefs));
    } catch (e) {
      console.error("Erro ao sincronizar notificacoes_config do servidor:", e);
    }
  }

  // Localização (geofencing), horário e meta das operações: cadastro
  // centralizado no servidor (tabela `configuracoes`), para que a cerca
  // virtual valha igual em qualquer dispositivo/colaboradora — não só no
  // navegador de quem configurou. Strings JSON, mesmo padrão do
  // notificacoes_config acima.
  if (config.operacoesGeoloc) {
    try {
      Object.assign(LOJAS_GEOLOC, JSON.parse(config.operacoesGeoloc));
    } catch (e) {
      console.error("Erro ao sincronizar operacoesGeoloc do servidor:", e);
    }
  }
  if (config.operacoesConfig) {
    try {
      Object.assign(OPERACOES_CONFIG, JSON.parse(config.operacoesConfig));
    } catch (e) {
      console.error("Erro ao sincronizar operacoesConfig do servidor:", e);
    }
  }
  descartarOperacoesRemovidas();
  if (config.geofenceRaioMetros !== undefined) {
    GEOFENCE_RAIO_METROS = parseInt(config.geofenceRaioMetros) || 50;
  }

  // Chave mestra de notificações de eventos (default: desativada)
  localStorage.setItem(NOTIF_MASTER_KEY, notifMasterFromValue(config.notificacoes_eventos_ativas) ? "1" : "0");
  renderNotificationTable();
}

// Dados da operação: só depois do login, com o token da sessão.
async function carregarDadosDaSessao() {
  if (!API_ONLINE || !currentUser) return;
  const lerConfig = async () => {
    const res = await fetch(`${API_BASE}/config`);
    if (res.ok) aplicarConfigDoServidor(await res.json());
  };
  // atualizarRegistros() mantém na tela o que ainda está na fila offline.
  const resultados = await Promise.allSettled([atualizarRegistros(), lerConfig()]);
  resultados.forEach(r => { if (r.status === "rejected") console.error("Erro ao puxar dados da API:", r.reason); });
  if (sessaoRecusada) return;
  await carregarColaboradores(); // com sessão vêm também os campos do cadastro
  // Fora do bloco acima: mesmo que registros/config tenham falhado, a
  // conferência de NF-e sincroniza.
  await sincronizarNfsDoServidor();
  aposCargaInicial();
  if (typeof renderNfCardsGallery === 'function') {
    try { renderNfCardsGallery(); } catch(e) { /* DOM pode não estar pronto ainda */ }
  }
}

// Depois de um novo PIN: relê tudo e reenvia o que ficou guardado.
async function retomarAposLogin() {
  if (_filaEmCurso) await _filaEmCurso.catch(() => {});
  if (dbBridge.envioEmCurso) await dbBridge.envioEmCurso.catch(() => {});
  await carregarDadosDaSessao();
  if (sessaoRecusada) return;
  renderizarRegistrosDaTela(currentActiveTab);
  if (currentActiveTab && FONTES_POR_TELA[currentActiveTab]) atualizarAoAbrir(currentActiveTab);
  if (currentUser && currentUser.role === "owner") atualizarSolicitacoes().catch(e => console.error(e));
}

/**
 * Mescla as NF-es do servidor com as que estão no aparelho.
 *
 * Antes isto era um Object.assign (servidor sobrescrevia tudo), o que apagava
 * contagens digitadas offline e ainda não enviadas. Agora o servidor manda na
 * estrutura da nota, mas uma contagem que só existe localmente é preservada.
 */
function mesclarNfs(locais, doServidor, pendentesNoInicio) {
  const resultado = Object.assign({}, locais);

  Object.keys(doServidor).forEach(chave => {
    const nfServidor = doServidor[chave];
    const nfLocal = resultado[chave];

    if (!nfLocal || !Array.isArray(nfLocal.products)) {
      resultado[chave] = nfServidor;
      return;
    }

    // Conferência ainda não enviada: a contagem do aparelho vence (uma pessoa por nota).
    if (nfLocal._pendente || (pendentesNoInicio && pendentesNoInicio.has(chave))) {
      resultado[chave] = mesclarNfPendente(nfLocal, nfServidor);
      return;
    }

    const locais = linhasPorChave(nfLocal.products);
    const chaves = chavesDasLinhas(nfServidor.products || []);
    (nfServidor.products || []).forEach((p, idx) => {
      const local = locais.get(chaves[idx]);
      if (!local) return;
      const semValorNoServidor = p.countedQty === '' || p.countedQty === undefined || p.countedQty === null;
      const temValorLocal = local.countedQty !== '' && local.countedQty !== undefined && local.countedQty !== null;
      if (semValorNoServidor && temValorLocal) p.countedQty = local.countedQty;
      // Guarda o crédito de estoque já aplicado neste aparelho, para não creditar de novo.
      if (!p.stockCreditApplied && local.stockCreditApplied) copiarCredito(local, p);
    });

    resultado[chave] = nfServidor;
  });

  return resultado;
}

// A mesma nota repete o código de um produto em várias linhas: cada linha é
// identificada pelo código mais a ocorrência dele ("123#0", "123#1"…).
function chavesDasLinhas(products) {
  const vistos = new Map();
  return products.map(p => {
    const code = String(p && p.code);
    const n = vistos.get(code) || 0;
    vistos.set(code, n + 1);
    return `${code}#${n}`;
  });
}

function linhasPorChave(products) {
  const chaves = chavesDasLinhas(products);
  return new Map(products.map((p, i) => [chaves[i], p]));
}

function copiarCredito(de, para) {
  ["stockCreditedUnits", "stockCreditApplied", "stockCreditedAt"].forEach(campo => {
    if (de[campo] !== undefined) para[campo] = de[campo];
  });
}

function mesclarNfPendente(nfLocal, nfServidor) {
  const locais = linhasPorChave(nfLocal.products);
  const chaves = chavesDasLinhas(nfServidor.products || []);
  const products = (nfServidor.products || []).map((p, idx) => {
    const local = locais.get(chaves[idx]);
    if (!local) return p;
    const junto = { ...p, countedQty: local.countedQty };
    if (local.stockCreditApplied) copiarCredito(local, junto);
    return junto;
  });
  const info = {
    ...nfServidor.info,
    concluidaEm: nfLocal.info.concluidaEm,
    ultimaContagemEm: nfLocal.info.ultimaContagemEm
  };
  return { ...nfLocal, info, products };
}

// Para o "Limpar dados": o que se perderia por ainda não ter ido ao servidor.
function avisoDeNaoEnviados() {
  carregarNfsLocais();
  const fila = getSyncQueue();
  const notas = new Set([...nfsPendentes(), ...fila.filter(i => i.type === "NF_CONFERENCIA" || i.type === "NF_ITEM").map(i => i.nfKey || i.nfNum)]).size;
  const produtos = Object.values(dbBridge.lerPendentes()).reduce((n, itens) => n + Object.keys(itens).length, 0) +
    fila.filter(i => i.type === "INVENTARIO").length;
  const outros = fila.filter(i => !["NF_CONFERENCIA", "NF_ITEM", "INVENTARIO"].includes(i.type)).length;
  const partes = [];
  if (notas) partes.push(`${notas} conferência(s) de NF-e`);
  if (produtos) partes.push(`contagem de estoque de ${produtos} produto(s)`);
  if (outros) partes.push(`${outros} outro(s) lançamento(s)`);
  return partes.length ? ` ATENÇÃO: ainda não foram enviados e serão perdidos: ${partes.join(", ")}.` : "";
}

// Chaves ("numero_loja") das notas com conferência ainda não enviada.
function nfsPendentes() {
  return Object.keys(importedNfs).filter(k => importedNfs[k] && importedNfs[k]._pendente);
}

// A sincronização pode terminar antes do DOMContentLoaded carregar o que está no
// aparelho: sem isto, um rascunho salvo seria sobrescrito ao recarregar a página.
function carregarNfsLocais() {
  const salvas = carregarJSON("cacaushow_imported_nfs", {});
  Object.keys(salvas).forEach(k => {
    if (!importedNfs[k] && salvas[k] && salvas[k].info) importedNfs[k] = salvas[k];
  });
}

function salvarNfsLocais() {
  localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
}

// Reimportar o arquivo de uma nota não pode apagar a contagem ainda não enviada.
function guardarNfImportada(chave, dados) {
  if (importedNfs[chave] && importedNfs[chave]._pendente) return;
  importedNfs[chave] = dados;
}

/**
 * Busca as NF-es no servidor e mescla com o que já está no aparelho.
 *
 * Isolada do restante da sincronização inicial de propósito: numa rede móvel
 * instável, um fetch falho de registros/pins/config não pode derrubar junto
 * a conferência de notas fiscais — antes disso acontecer, esse bloco vivia
 * dentro do mesmo try/catch de inicializarDados() e uma falha ali (comum em
 * 3G/4G, rara em wifi de desktop) fazia a tela de conferência no celular
 * ficar sem notas ou com contagens desatualizadas, mesmo com o servidor no
 * ar. Reaproveitada tanto na carga inicial quanto na atualização das telas.
 */
async function sincronizarNfsDoServidor() {
  try {
    carregarNfsLocais();
    // Quem estava pendente quando o pedido saiu continua valendo mesmo que o
    // envio termine antes da resposta (que ainda traz os dados antigos).
    const pendentesNoInicio = new Set(nfsPendentes());
    const resNfs = await fetch(`${API_BASE}/nfs`);
    if (!resNfs.ok) return false;
    const dataNfs = await resNfs.json();
    const serverNfs = {};
    dataNfs.forEach(nf => {
      if (!nf || !nf.numero) return;
      if (!nf.info) nf.info = {};
      if (nf.info.rawEmissaoDate) {
        nf.info.rawEmissaoDate = new Date(nf.info.rawEmissaoDate);
      }
      if (Array.isArray(nf.products)) {
        nf.products.forEach(p => {
          if (p.validade) p.validade = new Date(p.validade);
        });
      }
      const store = nf.info.targetStore ? nf.info.targetStore.toString() : '9175';
      nf.info.targetStore = store;
      const key = `${nf.numero.toString().trim()}_${store}`;
      serverNfs[key] = { info: nf.info, products: Array.isArray(nf.products) ? nf.products : [] };
    });
    importedNfs = mesclarNfs(importedNfs, serverNfs, pendentesNoInicio);
    salvarNfsLocais();
    return true;
  } catch (nfErr) {
    console.error("Erro ao sincronizar NF-es do servidor:", nfErr);
    return false;
  }
}


function carregarDadosLocais() {
  registros = carregarJSON(STORAGE_KEY, []);
  pins = carregarJSON(PIN_KEY, {});
  config = carregarJSON(CONFIG_KEY, { linkGrupo: "" });
}

// --- Salvar dados ---
async function salvarRegistroAPI(reg) {
  if (currentUser && currentUser.nome && currentUser.nome.includes("Treinamento")) {
    console.log("Modo Treinamento: Registro não armazenado no Banco de Dados/LocalStorage.");
    return true; // Retorna sucesso sem persistir
  }
  if (API_ONLINE) {
    try {
      const res = await fetch(`${API_BASE}/registros?usuario=${encodeURIComponent(currentUser ? currentUser.nome : "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reg)
      });
      if (res.ok) return true;
    } catch (e) {
      console.error("Erro ao salvar registro na API:", e);
    }
  }
  // Fallback Local
  registros.push(reg);
  salvarCacheLocal(STORAGE_KEY, registros);
  if (typeof addToSyncQueue === "function") {
    addToSyncQueue({ type: "CREATE", data: reg, usuario: currentUser ? currentUser.nome : "" });
  }
  return false;
}

async function atualizarRegistroAPI(id, dados) {
  let ok = false;
  if (API_ONLINE) {
    try {
      const res = await fetch(`${API_BASE}/registros/${id}?usuario=${encodeURIComponent(currentUser ? currentUser.nome : "")}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dados)
      });
      if (res.ok) ok = true;
    } catch (e) {
      console.error("Erro ao atualizar registro na API:", e);
    }
  }
  // Sempre atualiza localmente para manter UI e localStorage em sincronia
  const idx = registros.findIndex(r => String(r.id) === String(id));
  if (idx !== -1) {
    registros[idx] = { ...registros[idx], ...dados };
    salvarCacheLocal(STORAGE_KEY, registros);
  }
  if (!ok && typeof addToSyncQueue === "function") {
    addToSyncQueue({ type: "UPDATE", id, data: dados, usuario: currentUser ? currentUser.nome : "" });
  }
  return ok;
}

async function excluirRegistroAPI(id) {
  let excluido = false;
  if (API_ONLINE) {
    try {
      const res = await fetch(`${API_BASE}/registros/${id}?usuario=${encodeURIComponent(currentUser ? currentUser.nome : "")}`, {
        method: "DELETE"
      });
      if (res.ok) excluido = true;
    } catch (e) {
      console.error("Erro ao excluir registro na API:", e);
    }
  } else {
    excluido = true;
  }

  if (excluido) {
    const idx = registros.findIndex(r => String(r.id) === String(id));
    if (idx !== -1) {
      registros.splice(idx, 1);
      salvarCacheLocal(STORAGE_KEY, registros);
    }
    return true;
  }
  return false;
}

let motivoRecusaPin = ""; // texto do servidor quando recusa criar/trocar PIN
async function salvarPinAPI(usuario, pin) {
  motivoRecusaPin = "";
  if (API_ONLINE) {
    try {
      const res = await fetch(`${API_BASE}/pins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usuario, pin })
      });
      // No primeiro acesso o servidor já devolve o token. Quem chama decide se o usa:
      // um owner criando o PIN de outra pessoa não pode trocar a própria sessão.
      if (res.ok) return (await res.json().catch(() => ({}))).token || true;
      // Servidor recusou (sem sessão / sem permissão): não guarda o PIN novo só no
      // aparelho, senão a tela diria "alterado" com o servidor ainda no PIN antigo.
      if (res.status === 403) {
        const motivo = (await res.json().catch(() => ({}))).error;
        motivoRecusaPin = motivo || "";
        return null;
      }
      if (res.status === 401) return null;
    } catch (e) {
      console.error("Erro ao salvar PIN na API:", e);
    }
  }
  // Fallback Local
  pins[usuario] = pin;
  localStorage.setItem(PIN_KEY, JSON.stringify(pins));
  return false;
}


// ==================== SOLICITAÇÃO DE RETIRADA (autorização remota) ====================
// Fluxo: Alexandra propõe a retirada de um ou mais envelopes sem saber
// o PIN de Bruno/Isabella. O servidor cria a solicitação, avisa os owners por
// push e evento em tempo real, e cada owner autoriza (ou recusa) digitando o
// PRÓPRIO PIN no PRÓPRIO aparelho — nunca no da Líder de Operações.
async function criarSolicitacaoRetiradaAPI(dados) {
  const res = await fetch(`${API_BASE}/solicitacoes-retirada`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(dados)
  });
  if (!res.ok) {
    const erro = await res.json().catch(() => ({}));
    throw new Error(erro.error || "Falha ao criar solicitação de retirada.");
  }
  return res.json();
}

async function buscarSolicitacoesRetiradaPendentesAPI() {
  try {
    const res = await fetch(`${API_BASE}/solicitacoes-retirada?status=pendente`);
    if (!res.ok) return [];
    return await res.json();
  } catch (e) {
    console.error("Erro ao buscar solicitações de retirada pendentes:", e);
    return [];
  }
}

async function autorizarSolicitacaoRetiradaAPI(id, pin) {
  const res = await fetch(`${API_BASE}/solicitacoes-retirada/${id}/autorizar`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ actorUsuario: currentUser.nome, pin })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Falha ao autorizar retirada."), { status: res.status });
  return data;
}

async function recusarSolicitacaoRetiradaAPI(id, motivo) {
  const res = await fetch(`${API_BASE}/solicitacoes-retirada/${id}/recusar`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ actorUsuario: currentUser.nome, motivo })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Falha ao recusar retirada."), { status: res.status });
  return data;
}

async function salvarConfigAPI(chave, valor) {
  if (API_ONLINE) {
    try {
      const res = await fetch(`${API_BASE}/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chave, valor })
      });
      if (res.ok) return true;
    } catch (e) {
      console.error("Erro ao salvar config na API:", e);
    }
  }
  // Fallback Local
  config[chave] = valor;
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  return false;
}

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function formatBRL(v) {
  return (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatDataHora(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function diffDias(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  return Math.floor(ms / (1000 * 60 * 60 * 24));
}

function mesmoDia(isoA, isoB) {
  const a = new Date(isoA), b = new Date(isoB);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

// ==========================================================================
// TEMA & CONFIGURAÇÕES GERAIS (HuB Operações)
// ==========================================================================
function aplicarTema() {
  // Modo escuro removido: o app opera exclusivamente no tema claro.
  document.documentElement.setAttribute("data-theme", "light");
}

function carregarConfiguracoes() {
  config = carregarJSON(CONFIG_KEY, {
    linkGrupo: "",
    sessionTimeout: 1800,
    whatsappGrupos: {},
    operacoesGeoloc: {},
    operacoesConfig: {},
    geofenceRaioMetros: 50
  });

  // Personalização de cor de destaque removida: o app usa a paleta fixa da
  // marca definida em style.css. Limpa a preferência antiga salva localmente
  // para que navegadores já usados não fiquem com um acento sobrescrito.
  if (config.accentColor !== undefined) {
    delete config.accentColor;
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  }
  document.documentElement.style.removeProperty('--wine');
  document.documentElement.style.removeProperty('--wine-light');

  // Aplicar Tema (sempre claro)
  aplicarTema();

  // Configurar timeout da sessão
  const timeoutVal = parseInt(config.sessionTimeout !== undefined ? config.sessionTimeout : 1800);
  if (timeoutVal === 0) {
    sessionTimeoutMs = 0;
  } else {
    sessionTimeoutMs = timeoutVal * 1000;
  }

  // Sobrescrever grupos de WhatsApp com os links salvos no config
  if (config.whatsappGrupos) {
    Object.assign(WHATSAPP_GRUPOS, config.whatsappGrupos);
    delete WHATSAPP_GRUPOS["Mário Covas"]; // unidade desativada: ignora link legado salvo
  }

  // Sobrescrever localização/horário/meta das operações com os valores salvos.
  // Um valor pode chegar aqui já parseado (objeto) ou ainda como string JSON
  // (config antigo salvo direto pelo fallback local de salvarConfigAPI) —
  // sem esse parse, Object.assign espalha os caracteres da string em chaves
  // numéricas (0, 1, 2, ...) e corrompe LOJAS_GEOLOC/OPERACOES_CONFIG.
  if (config.operacoesGeoloc) {
    try {
      const geoloc = typeof config.operacoesGeoloc === "string" ? JSON.parse(config.operacoesGeoloc) : config.operacoesGeoloc;
      Object.assign(LOJAS_GEOLOC, geoloc);
    } catch (e) {
      console.error("Erro ao ler operacoesGeoloc do config local:", e);
    }
  }
  if (config.operacoesConfig) {
    try {
      const opConfig = typeof config.operacoesConfig === "string" ? JSON.parse(config.operacoesConfig) : config.operacoesConfig;
      Object.assign(OPERACOES_CONFIG, opConfig);
    } catch (e) {
      console.error("Erro ao ler operacoesConfig do config local:", e);
    }
  }
  descartarOperacoesRemovidas();
  if (config.geofenceRaioMetros !== undefined) {
    GEOFENCE_RAIO_METROS = parseInt(config.geofenceRaioMetros) || 50;
  }
}

// Inicializar carregamento de configurações e aplicar imediatamente
(function initConfiguracoes() {
  carregarConfiguracoes();
})();


// ==========================================================================
// LOGIN / PERFIS / PIN
// ==========================================================================
const loginOverlay = document.getElementById("login-overlay");
const loginStepCards = document.getElementById("login-step-cards");
const loginStepPin = document.getElementById("login-step-pin");
const loginUserGrid = document.getElementById("login-user-grid");
const loginBackBtn = document.getElementById("login-back-btn");
const loginUsuarioNomeSpan = document.getElementById("login-usuario-nome");
const loginUsuarioAvatar = document.getElementById("login-usuario-avatar");
const loginPinLabel = document.getElementById("login-pin-label");
const loginPinInput = document.getElementById("login-pin");
const loginPinConfirmWrap = document.getElementById("login-pin-confirm-wrap");
const loginPinConfirmInput = document.getElementById("login-pin-confirm");
const loginMsg = document.getElementById("login-msg");
const loginEntrarBtn = document.getElementById("login-entrar");
const appEl = document.getElementById("app");

let loginUsuarioSelecionado = null;

// Emojis amigáveis/carinhosos para o avatar de cada colaborador(a) — sem
// nenhuma relação com aparência ou características pessoais. A escolha é
// estável durante a semana (todo mundo vê sempre o mesmo emoji enquanto a
// semana não vira) e roda automaticamente 1x por semana para todos.
const EMOJIS_AMIGAVEIS = ['😊', '🤗', '🥰', '😄', '✨', '🌟', '💛', '🌸', '🍀', '🌻', '💫', '🌈', '😇', '🧡'];

function getSemanaAtual() {
  return Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
}

function getEmojiUsuario(nome) {
  const chave = `${nome}-${getSemanaAtual()}`;
  let hash = 0;
  for (let i = 0; i < chave.length; i++) {
    hash = (hash * 31 + chave.charCodeAt(i)) >>> 0;
  }
  return EMOJIS_AMIGAVEIS[hash % EMOJIS_AMIGAVEIS.length];
}

function renderLoginUserGrid() {
  loginUserGrid.innerHTML = "";
  const ultimoUsuario = localStorage.getItem("ultimo_usuario_login");
  USERS.filter(u => u.ativo !== false).forEach(u => {
    const isUltimo = u.nome === ultimoUsuario;
    const card = document.createElement("button");
    card.type = "button";
    card.className = "login-user-card" + (isUltimo ? " ultimo-acesso" : "");
    card.setAttribute("role", "listitem");
    card.innerHTML = `
      ${isUltimo ? '<span class="login-user-badge">⚡ Último Acesso</span>' : ''}
      <span class="login-user-avatar">${getEmojiUsuario(u.nome)}</span>
      <span class="login-user-name">${u.nome}</span>
    `;
    card.addEventListener("click", () => selecionarUsuarioLogin(u.nome));
    loginUserGrid.appendChild(card);
  });
}
const usuariosEmCache = carregarJSON("cacaushow_users_cache", null);
if (Array.isArray(usuariosEmCache) && usuariosEmCache.length) USERS = usuariosEmCache;
renderLoginUserGrid();

// Até o servidor responder não se sabe quem já tem PIN: o campo fica travado
// para ninguém receber "Crie seu PIN" por engano.
let dadosCarregados = false;

function atualizarModoPin() {
  loginPinInput.disabled = loginPinConfirmInput.disabled = loginEntrarBtn.disabled = !dadosCarregados;
  if (!dadosCarregados) {
    loginPinConfirmWrap.classList.add("hidden");
    loginEntrarBtn.textContent = "Carregando…";
    return;
  }
  if (pins[loginUsuarioSelecionado]) {
    loginPinLabel.textContent = "PIN (4 dígitos)";
    loginPinConfirmWrap.classList.add("hidden");
    loginEntrarBtn.textContent = "Entrar";
  } else {
    loginPinLabel.textContent = "Crie seu PIN (4 dígitos)";
    loginPinConfirmWrap.classList.remove("hidden");
    loginEntrarBtn.textContent = "Criar PIN e Entrar";
  }
}

function selecionarUsuarioLogin(nome) {
  loginUsuarioSelecionado = nome;
  loginMsg.classList.add("hidden");
  loginUsuarioNomeSpan.textContent = nome;
  loginUsuarioAvatar.textContent = getEmojiUsuario(nome);
  loginPinInput.value = "";
  loginPinConfirmInput.value = "";

  atualizarModoPin();

  loginStepCards.classList.remove("slide-out-left");
  loginStepPin.classList.remove("slide-in-right");
  loginStepCards.classList.add("slide-out-left");
  
  setTimeout(() => {
    loginStepCards.classList.add("hidden");
    loginStepCards.classList.remove("slide-out-left");
    loginStepPin.classList.remove("hidden");
    loginStepPin.classList.add("slide-in-right");
    
    // Reset/clear dots for new input
    updatePinDots(loginPinInput, "pin-dots-login");
    updatePinDots(loginPinConfirmInput, "pin-dots-confirm");
    
    setTimeout(() => loginPinInput.focus(), 50);
  }, 200);
}

loginBackBtn.addEventListener("click", () => {
  loginUsuarioSelecionado = null;
  loginStepPin.classList.remove("slide-in-right");
  loginStepPin.classList.add("hidden");
  loginStepCards.classList.remove("hidden");
  loginStepCards.classList.add("slide-in-right");
  loginMsg.classList.add("hidden");
  
  loginPinInput.value = "";
  loginPinConfirmInput.value = "";
  updatePinDots(loginPinInput, "pin-dots-login");
  updatePinDots(loginPinConfirmInput, "pin-dots-confirm");
  
  setTimeout(() => {
    loginStepCards.classList.remove("slide-in-right");
  }, 350);
});

function pinValido(v) { return /^\d{4}$/.test(v); }

function resetLoginForm() {
  loginUsuarioSelecionado = null;
  loginPinInput.value = "";
  loginPinConfirmInput.value = "";
  updatePinDots(loginPinInput, "pin-dots-login");
  updatePinDots(loginPinConfirmInput, "pin-dots-confirm");
  loginPinConfirmWrap.classList.add("hidden");
  loginMsg.classList.add("hidden");
  loginEntrarBtn.textContent = "Entrar";
  loginStepPin.classList.add("hidden");
  loginStepCards.classList.remove("hidden");
}

loginEntrarBtn.addEventListener("click", async () => {
  const nome = loginUsuarioSelecionado;
  if (!nome) { mostrarErroLogin("Selecione seu nome."); return; }
  const user = USERS.find(u => u.nome === nome);
  const pinDigitado = loginPinInput.value.trim();

  // Se o campo de confirmação NÃO está escondido, o usuário está criando seu PIN
  const ehCriacao = !loginPinConfirmWrap.classList.contains("hidden");

  if (ehCriacao) {
    const confirma = loginPinConfirmInput.value.trim();
    if (!pinValido(pinDigitado)) { mostrarErroLogin("O PIN deve ter exatamente 4 dígitos."); return; }
    if (pinDigitado !== confirma) { mostrarErroLogin("Os PINs não conferem."); return; }
    const salvo = await salvarPinAPI(nome, pinDigitado);
    if (salvo === null) {
      // O servidor recusou a criação: o mais provável é o nome já ter PIN.
      pins[nome] = '****';
      atualizarModoPin();
      mostrarErroLogin(motivoRecusaPin || "Não foi possível criar o PIN. Se este nome já tem um, digite-o para entrar; senão, fale com um owner.");
      return;
    }
    if (salvo) {
      pins[nome] = '****';
      localStorage.setItem(PIN_KEY, JSON.stringify(pins));
      if (typeof salvo === "string") guardarTokenSessao(salvo);
      else try {
        const res = await fetch(`${API_BASE}/auth/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usuario: nome, pin: pinDigitado })
        });
        const result = await res.json();
        if (result.valid) guardarTokenSessao(result.token);
      } catch (e) {
        console.error("Não foi possível abrir a sessão:", e);
      }
    }
    // Sem conexão o PIN fica no aparelho e o servidor pede o PIN na sincronização.
  } else {
    // Autenticação com PIN existente
    if (API_ONLINE) {
      try {
        const res = await fetch(`${API_BASE}/auth/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usuario: nome, pin: pinDigitado })
        });
        const result = await res.json();
        if (result.hasPin === false) {
          delete pins[nome];
          localStorage.setItem(PIN_KEY, JSON.stringify(pins));
          loginPinLabel.textContent = "Crie seu PIN (4 dígitos)";
          loginPinConfirmWrap.classList.remove("hidden");
          loginEntrarBtn.textContent = "Criar PIN e Entrar";
          mostrarErroLogin("Usuário não possui PIN. Por favor, crie seu PIN e confirme.");
          return;
        }
        if (!result.valid) {
          mostrarErroLogin(result.inativo ? "Acesso desativado. Fale com um owner." : (result.error || "PIN incorreto."));
          return;
        }
        guardarTokenSessao(result.token);
      } catch (e) {
        if (pins[nome] && pins[nome] !== '****' && pinDigitado !== pins[nome]) {
          mostrarErroLogin("PIN incorreto.");
          return;
        }
      }
    } else {
      if (pins[nome] && pins[nome] !== '****' && pinDigitado !== pins[nome]) {
        mostrarErroLogin("PIN incorreto.");
        return;
      }
    }
  }

  currentUser = user;
  localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
  localStorage.setItem("ultimo_usuario_login", user.nome);
  sessaoRecusada = false;
  // Lê os dados antes de abrir o app (o resumo matinal usa os registros).
  loginEntrarBtn.disabled = true;
  loginEntrarBtn.textContent = "Carregando…";
  try {
    await carregarDadosDaSessao();
  } finally {
    loginEntrarBtn.disabled = false;
    loginEntrarBtn.textContent = "Entrar";
  }
  if (!currentUser) return;
  if (sessaoRecusada) {
    sessaoRecusada = false;
    mostrarErroLogin("Não foi possível abrir a sessão. Digite o PIN de novo.");
    return;
  }
  resetLoginForm();
  entrarNoApp();
});

function mostrarErroLogin(msg) {
  loginMsg.textContent = msg;
  loginMsg.classList.remove("hidden");
}

document.getElementById("btn-trocar-usuario").addEventListener("click", () => {
  currentUser = null;
  localStorage.removeItem(USER_KEY);
  limparTokenSessao();
  fecharPedidoDePin();
  resetLoginForm();
  appEl.classList.add("hidden");
  loginOverlay.classList.remove("hidden");
  atualizarNotificacoes();
});

// Iniciais do avatar: duas letras, como no design mobile publicado.
// "Maria Clara" -> MC, "Alexandra" -> AL, "Bruno" -> BR. Uma letra só ficava
// ambígua num time onde três pessoas começam com A.
function iniciaisDoUsuario(nome) {
  if (!nome) return "U";
  const partes = String(nome).trim().split(/\s+/).filter(Boolean);
  if (partes.length >= 2) return (partes[0][0] + partes[1][0]).toUpperCase();
  return partes[0].slice(0, 2).toUpperCase();
}

// Linha de escopo do cabeçalho: de qual recorte de dados é a tela.
// Quem opera uma loja vê a loja; quem acompanha várias vê a contagem, porque
// listar quatro nomes não cabe numa linha de 200px e a contagem é a
// informação que muda a leitura ("isto é o consolidado, não a minha loja").
function escopoDoUsuario() {
  if (!currentUser) return "";
  const labels = typeof UNIDADE_LABEL_TEXTO !== "undefined" ? UNIDADE_LABEL_TEXTO : {};
  const bruto = currentUser.unidade || "";

  if (currentUser.role === "consultora_dashboard") return "Operação · todas as unidades";
  if (bruto === "all" || bruto === "") {
    return currentUser.role === "owner" ? "Todas as unidades" : "Sem unidade definida";
  }

  const unidades = String(bruto).split(",").map(u => u.trim()).filter(u => u && !u.startsWith("fa-"));
  if (unidades.length === 1) {
    // "9175 - Marambaia" -> "Marambaia · 9175": o nome vem primeiro porque é
    // o que a consultora usa para falar da loja; o código fica de conferência.
    const label = labels[unidades[0]] || unidades[0];
    const m = /^(\S+)\s*-\s*(.+)$/.exec(label);
    return m ? `${m[2]} · ${m[1]}` : label;
  }
  return `${unidades.length} unidades`;
}

function entrarNoApp() {
  loginOverlay.classList.add("hidden");
  if (sessaoRecusada) pedirPinDeNovo();
  else fecharPedidoDePin();

  // Atualizar dados de Perfil (BlueDox style) na Topbar
  if (currentUser) {
    const avatarEl = document.getElementById("topbar-user-avatar");
    const nameEl = document.getElementById("topbar-user-name");
    const scopeEl = document.getElementById("topbar-user-scope");
    if (avatarEl) avatarEl.textContent = iniciaisDoUsuario(currentUser.nome);
    if (nameEl) nameEl.textContent = currentUser.nome.split(" ")[0] || "Usuário";
    // A linha de escopo só aparece na casca compacta (ver style.css): no
    // celular o cabeçalho é a única peça que diz de qual loja são os números
    // da tela — no desktop isso já está na barra lateral.
    if (scopeEl) scopeEl.textContent = escopoDoUsuario();
  }

  // Badge do sino: antes só disparava dentro do Dashboard (Owner), que o
  // operador nunca abre. Agora que o sino/Avisos serve todo mundo, precisa
  // de um número certo desde o primeiro segundo logado, não só depois de
  // visitar uma aba específica.
  atualizarNotificacoes();
  // O operador precisa do inventário da própria loja para o aviso de validade.
  if (currentUser && currentUser.role === "consultora") {
    dbBridge.carregarDoServidor(lojaDoOperador()).then(agendarAtualizacaoAvisos);
  }

  inscreverPushNotificacoes();

  // Se existir alguma retirada aguardando autorização, abre o modal de PIN
  // sozinho assim que o owner entra no app (cobre o caso de ele estar offline
  // quando a Líder de Operações fez a solicitação).
  if (currentUser.role === "owner") {
    carregarSolicitacoesRetiradaPendentes();
  }

  // Não há mais escolha de módulo depois do login: o sistema inteiro é o
  // Cacau Show e os antigos módulos (RH, Ponto) viraram submenus da sidebar.
  // O único desvio que ainda existe aqui é a escolha de UNIDADE, para quem
  // opera mais de uma loja. O parâmetro "?modulo=" de deep links antigos é
  // ignorado; só "?tab=" continua valendo (lido dentro de iniciarApp).
  const unidadesStr = currentUser && currentUser.unidade ? currentUser.unidade : "";
  const unidades = unidadesStr !== "all" && unidadesStr !== "" ? unidadesStr.split(",").map(u => u.trim()).filter(u => u && !u.startsWith("fa-")) : [];

  if (unidadesStr === "all" || unidades.length === 0) {
    iniciarApp();
  } else if (unidades.length === 1) {
    const singleUnit = unidades[0];

    setTimeout(() => {
      const nomeLoja = OPERACOES_ALIASES[singleUnit] || singleUnit;
      
      const selectLoja = document.getElementById("loja");
      if (selectLoja) {
        selectLoja.value = nomeLoja;
        selectLoja.dispatchEvent(new Event("change"));
      }
    }, 150);

    iniciarApp();
  } else {
    // Múltiplas unidades
    mostrarSelecaoUnidade(unidades);
  }
}

function mostrarSelecaoUnidade(unidadesArray) {
  const overlay = document.getElementById("unit-selection-overlay");
  const container = document.getElementById("unit-selection-cards");
  container.innerHTML = "";
  appEl.classList.add("hidden");

  unidadesArray.forEach(unidadeRaw => {
    const nomeLoja = OPERACOES_ALIASES[unidadeRaw] || unidadeRaw;

    const btn = document.createElement("button");
    btn.className = "module-card card-cacau";
    btn.innerHTML = `
      <span class="mod-icon"><svg class="ico-svg" style="color: var(--gold);" aria-hidden="true"><use href="#ico-cookie-bite"></use></svg></span>
      <h3>${nomeLoja}</h3>
      <p>Cacau Show</p>
    `;
    btn.onclick = () => {
      overlay.classList.add("hidden");

      setTimeout(() => {
        const selectLoja = document.getElementById("loja");
        if (selectLoja) {
          selectLoja.value = nomeLoja;
          selectLoja.dispatchEvent(new Event("change"));
        }
      }, 150);

      iniciarApp();
    };
    container.appendChild(btn);
  });

  overlay.classList.remove("hidden");
}

// Entrada única do app depois do login. Não recebe mais "módulo": o sistema
// inteiro é o Cacau Show, e o que antes era escolha de módulo (Cacau Show /
// RH / Ponto) virou submenu da sidebar. Quem decide o que a pessoa enxerga
// é só o perfil, via TABS_POR_ROLE — sem nenhum filtro por módulo por cima.
// Também é chamada sem argumento para recarregar permissões quando o role
// muda no servidor (ver carregarColaboradores()).
function iniciarApp() {
  appEl.classList.remove("hidden");

  document.getElementById("user-badge").textContent = currentUser.nome;

  const tabsPermitidas = [...(TABS_POR_ROLE[currentUser.role] || [])];

  // Os passo a passo de importação são material de apoio de quem opera a
  // extração no Cacau Digital: Líder de Operações (consultora_dashboard) e
  // owner, que administra o sistema. Para os demais perfis só ocupam espaço.
  const mostrarPassoAPasso = currentUser.role === "consultora_dashboard" || currentUser.role === "owner";
  ["passo-a-passo-xml"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle("hidden", !mostrarPassoAPasso);
  });

  // Painel admin do Ponto (Resumo/Atestado/Histórico/Relatório por Operação):
  // colaboradoras comuns só batem ponto — Resumo, Atestado e Histórico saem
  // por completo da tela delas (não é uma seção recolhida, some mesmo).
  const mostrarPontoAdmin = currentUser.role === "consultora_dashboard" || currentUser.role === "owner";
  const pontoPainelAdmin = document.getElementById("ponto-painel-admin");
  if (pontoPainelAdmin) pontoPainelAdmin.classList.toggle("hidden", !mostrarPontoAdmin);

  document.querySelectorAll(".tab-btn").forEach(btn => {
    const permitido = tabsPermitidas.includes(btn.dataset.tab);
    btn.classList.toggle("hidden", !permitido);
  });

  // Visibilidade dos submenus (acordeões) da sidebar: um módulo some inteiro
  // se nenhuma das suas telas estiver liberada para o perfil atual. Percorre
  // todos os .sidebar-group em vez de uma lista fixa de ids, pra um submenu
  // novo no HTML já entrar na regra sem precisar ser registrado aqui.
  document.querySelectorAll(".sidebar-group").forEach(group => {
    const temTabVisivel = Array.from(group.querySelectorAll(".tab-btn")).some(btn => !btn.classList.contains("hidden"));
    group.classList.toggle("hidden", !temTabVisivel);
  });

  // Menu rápido (grade desktop + barra mobile), curado por perfil
  renderMenuRapido();
  document.getElementById("bottom-nav").classList.remove("hidden");
  document.getElementById("fab-novo-registro").classList.remove("hidden");

  // Aba de entrada: Owner cai no Dashboard; os demais perfis ficam onde
  // estavam, desde que a aba continue permitida. ativarTab() cuida de abrir
  // o submenu que contém a aba escolhida.
  if (currentUser.role === "owner") {
    ativarTab("dashboard");
  } else {
    const ativa = document.querySelector(".tab-panel.active")?.id.replace("tab-", "");
    if (!tabsPermitidas.includes(ativa)) {
      ativarTab(tabsPermitidas[0]);
    } else {
      ativarTab(ativa, true);
    }
  }

  // Deep link vindo de notificação push (ex.: "?tab=nfe-owner"):
  // sobrepõe a aba padrão definida acima, sempre que a aba pedida for permitida
  // para o perfil logado. Roda uma única vez por carregamento — a URL é limpa
  // em seguida para não reabrir a mesma aba a cada F5.
  const tabDeepLink = new URLSearchParams(location.search).get("tab");
  if (tabDeepLink && tabsPermitidas.includes(tabDeepLink)) {
    ativarTab(tabDeepLink);
    history.replaceState(null, "", location.pathname);
  }

  // Sugerir Abertura/Fechamento por hora e restaurar rascunhos salvos
  preselecionarOperacaoPorHorario();
  restaurarRascunhosForm();
  inicializarCorOperacaoSelects();

  // Verificar aviso de Inventário Mensal Obrigatório para colaboradoras Cacau Show
  verificarInventarioMensalNotificacao();

  // Configurações específicas por role
  // Consultor Cacau Show
  const consultorSelect = document.getElementById("consultor");
  if (currentUser.role !== "owner") {
    consultorSelect.value = currentUser.nome;
    consultorSelect.disabled = true;
  } else {
    consultorSelect.disabled = false;
  }

  const isBruno = currentUser && currentUser.nome === "Bruno";
  document.querySelectorAll(".col-bruno").forEach(el => {
    el.classList.toggle("hidden", !isBruno);
  });

  renderDashboard();
  renderHistorico();
  atualizarNotificacoes(); // de novo: a barra de baixo acabou de ser montada
  resetSessionTimer();
  mostrarResumoMatinal();
}

/**
 * Função para calcular se a data atual corresponde ao 1º dia útil da última semana do mês
 * e notificar as colaboradoras da Cacau Show com prazo de 2 dias úteis, notificando Alexandra.
 */
function verificarInventarioMensalNotificacao() {
  if (!currentUser) return;
  
  const hoje = new Date();
  const ano = hoje.getFullYear();
  const mes = hoje.getMonth(); // 0-indexed
  const diaSemana = hoje.getDay(); // 0=Dom, 1=Seg, 2=Ter...

  // Obter o último dia do mês
  const ultimoDiaMes = new Date(ano, mes + 1, 0);
  const totalDiasMes = ultimoDiaMes.getDate();

  // Encontrar o 1º dia útil da última semana (últimos 7 dias do mês)
  let primeiroDiaUtilUltimaSemana = null;
  for (let d = totalDiasMes - 6; d <= totalDiasMes; d++) {
    const dataTemp = new Date(ano, mes, d);
    const dayOfWeek = dataTemp.getDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) { // Não é Sábado nem Domingo
      primeiroDiaUtilUltimaSemana = dataTemp;
      break;
    }
  }

  if (!primeiroDiaUtilUltimaSemana) return;

  // Verificar se HOJE é o 1º dia útil da última semana
  const isHojePrimeiroDiaUtil = hoje.getDate() === primeiroDiaUtilUltimaSemana.getDate() &&
                                hoje.getMonth() === primeiroDiaUtilUltimaSemana.getMonth() &&
                                hoje.getFullYear() === primeiroDiaUtilUltimaSemana.getFullYear();

  if (!isHojePrimeiroDiaUtil) return;

  // Evitar notificação repetida no mesmo dia para o mesmo usuário
  const storageKey = `inv_alert_${ano}_${mes}_${currentUser.nome}`;
  if (localStorage.getItem(storageKey)) return;

  // Calcular a data de término (2 dias úteis após o 1º dia útil)
  let diasAdicionados = 0;
  let dataTermino = new Date(primeiroDiaUtilUltimaSemana);
  while (diasAdicionados < 2) {
    dataTermino.setDate(dataTermino.getDate() + 1);
    const dow = dataTermino.getDay();
    if (dow !== 0 && dow !== 6) {
      diasAdicionados++;
    }
  }

  const dataInicioStr = primeiroDiaUtilUltimaSemana.toLocaleDateString('pt-BR');
  const dataTerminoStr = dataTermino.toLocaleDateString('pt-BR');

  // Disparar Notificação Silenciosa para Alexandra (Gestão/Dashboard) sobre o início e fim do prazo
  const notifKeyAlexandra = `inv_notif_alexandra_${ano}_${mes}`;
  if (!localStorage.getItem(notifKeyAlexandra)) {
    localStorage.setItem(notifKeyAlexandra, "true");
    fetch('/api/notificar-gestao', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destinatarios: getDestinatariosNotificacao('inventario_inicio'),
        assunto: `📋 AVISO: Início do Inventário Mensal Obrigatório (${dataInicioStr})`,
        mensagem: `Atenção Alexandra, o Inventário Mensal Obrigatório das operações foi iniciado hoje (${dataInicioStr}). O prazo para conclusão pelas colaboradoras é de 2 dias úteis, finalizando em ${dataTerminoStr}.`,
        operador: currentUser.nome
      })
    }).catch(err => console.error('Erro notificação Alexandra:', err));
  }

  // Exibir Pop-up de Alerta para a Colaboradora
  setTimeout(() => {
    showModal(
      `⚠️ INVENTÁRIO MENSAL OBRIGATÓRIO INICIADO!\n\nHoje (${dataInicioStr}) é o primeiro dia útil para a realização do Inventário Cego Mensal Obrigatório de estoque e validade.\n\n⏰ Prazo para conclusão: 2 dias úteis (Término até ${dataTerminoStr}).\n\nPor favor, acesse a aba "Inventário de Estoque" no Módulo Logística para iniciar a contagem.`,
      {
        icon: "📋",
        title: "Inventário Mensal Obrigatório",
        btnText: "Entendi / Ir para Inventário",
        btnClass: "bg-accent-soft hover:bg-surface-hover text-ink font-bold"
      }
    ).then(() => {
      localStorage.setItem(storageKey, "true");
      ativarTab("inventario-estoque");
    });
  }, 600);
}

function renderApp() {
  dadosCarregados = true;
  // Sessão salva (ou nome já escolhido) de quem saiu do cadastro: volta à lista de nomes.
  if (currentUser && !USERS.some(u => u.nome === currentUser.nome)) {
    currentUser = null;
    localStorage.removeItem(USER_KEY);
    limparTokenSessao();
  }
  if (loginUsuarioSelecionado && !USERS.some(u => u.nome === loginUsuarioSelecionado)) resetLoginForm();
  appEl.classList.remove("app-carregando");
  // Online, sessão salva sem token válido não entra direto: pede o PIN.
  const entraDireto = !!currentUser && PERFIS_ENTRADA_DIRETA.includes(currentUser.role) &&
    (!API_ONLINE || (temTokenSessao() && !sessaoRecusada));
  sessaoRecusada = false;
  if (!entraDireto) appEl.classList.add("hidden");
  if (loginUsuarioSelecionado) atualizarModoPin();
  if (entraDireto) {
    // Sessão salva de Owner/Líder de Operações: pula o login e cai direto
    // no menu principal, sem passar pela tela de PIN.
    entrarNoApp();
    return;
  }

  if (currentUser) {
    // Sessão salva, mas esse perfil tem que digitar o PIN toda vez que
    // entra no sistema — pula direto para a etapa de PIN (nome já
    // preenchido), sem passar pela seleção de "Quem é você?".
    const nomeSalvo = currentUser.nome;
    currentUser = null;
    localStorage.removeItem(USER_KEY);
    limparTokenSessao();
    loginOverlay.classList.remove("hidden");
    // Quem já escolheu um nome enquanto carregava não perde a escolha.
    if (!loginUsuarioSelecionado) selecionarUsuarioLogin(nomeSalvo);
  } else {
    loginOverlay.classList.remove("hidden");
  }
}

// --- Configurações Globais ---
const btnGlobalConfig = document.getElementById("btn-global-configuracoes");
if (btnGlobalConfig) {
  btnGlobalConfig.addEventListener("click", () => {
    ativarTab("configuracoes");
  });
}

// --- Trocar PIN ---
const modalTrocarPin = document.getElementById("modal-trocar-pin");
document.getElementById("btn-trocar-pin").addEventListener("click", () => {
  document.getElementById("pin-atual").value = "";
  document.getElementById("pin-novo").value = "";
  document.getElementById("pin-novo-confirma").value = "";
  document.getElementById("trocar-pin-msg").classList.add("hidden");
  modalTrocarPin.classList.remove("hidden");
});
document.getElementById("trocar-pin-cancelar").addEventListener("click", () => modalTrocarPin.classList.add("hidden"));
document.getElementById("trocar-pin-salvar").addEventListener("click", async () => {
  const atual = document.getElementById("pin-atual").value.trim();
  const novo = document.getElementById("pin-novo").value.trim();
  const confirma = document.getElementById("pin-novo-confirma").value.trim();
  const msg = document.getElementById("trocar-pin-msg");

  function erro(texto) { msg.textContent = texto; msg.classList.remove("hidden"); }

  if (!pinValido(novo)) { erro("O novo PIN deve ter exatamente 4 dígitos."); return; }
  if (novo !== confirma) { erro("Os novos PINs não conferem."); return; }
  if (!API_ONLINE) { erro("Sem conexão. Tente trocar o PIN quando a internet voltar."); return; }

  // O aparelho não guarda o PIN (só "****"): quem confere o atual é o servidor.
  // Sem PIN gravado no servidor (hasPin false), o novo passa a ser o primeiro.
  try {
    const res = await fetch(`${API_BASE}/auth/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usuario: currentUser.nome, pin: atual })
    });
    const conferido = await res.json();
    if (conferido.hasPin !== false && !conferido.valid) { erro(conferido.error || "PIN atual incorreto."); return; }
    guardarTokenSessao(conferido.token);
  } catch (e) {
    erro("Não foi possível conferir o PIN atual. Tente de novo.");
    return;
  }

  const salvo = await salvarPinAPI(currentUser.nome, novo);
  if (salvo === null) { erro(motivoRecusaPin || "Sessão expirada. Entre novamente com o PIN atual para trocá-lo."); return; }
  if (salvo === false) { erro("Não foi possível gravar o PIN no servidor. Tente de novo."); return; }
  if (typeof salvo === "string") guardarTokenSessao(salvo);
  pins[currentUser.nome] = "****";
  localStorage.setItem(PIN_KEY, JSON.stringify(pins));
  modalTrocarPin.classList.add("hidden");
  showModal("PIN alterado com sucesso!", { icon: "✅", title: "Sucesso", btnText: "Fechar" });
});

// --- Tabs & Histórico de Navegação ---
var tabHistoryStack = [];
var currentActiveTab = null;

function ativarTab(tabName, skipHistory = false) {
  // Saiu do inventário: manda o que foi contado.
  if (currentActiveTab === "inventario-estoque" && tabName !== "inventario-estoque") dbBridge.enviarPendentes();

  if (currentActiveTab && currentActiveTab !== tabName && !skipHistory) {
    tabHistoryStack.push(currentActiveTab);
    if (tabHistoryStack.length > 30) tabHistoryStack.shift();
  }
  currentActiveTab = tabName;

  // Painel que começa como "hidden" e deve voltar a ser hidden quando inativo
  const PANELS_HIDDEN_BY_DEFAULT = ["auditoria", "importacoes", "importar-meta", "conferencia-nfe", "inventario-estoque", "meta-hora-hora", "configuracoes", "controle-ponto", "aniversarios", "hoje", "avisos"];

  document.querySelectorAll(".tab-btn").forEach(b => {
    b.classList.remove("active");
    b.setAttribute("aria-selected", "false");
    b.setAttribute("tabindex", "-1");
  });

  // Remove active de todos os painéis e re-oculta os que eram hidden por padrão
  document.querySelectorAll(".tab-panel").forEach(p => {
    p.classList.remove("active");
    const panelId = p.id.replace("tab-", "");
    if (PANELS_HIDDEN_BY_DEFAULT.includes(panelId) && panelId !== tabName) {
      p.classList.add("hidden");
    }
  });

  const activeBtn = document.querySelector(`.tab-btn[data-tab="${tabName}"]`);
  if (activeBtn) {
    activeBtn.classList.add("active");
    activeBtn.setAttribute("aria-selected", "true");
    activeBtn.setAttribute("tabindex", "0");
  }

  // Abre o submenu (acordeão) que contém a aba ativa e recolhe os demais. Com
  // os módulos virando submenus do Cacau Show, as telas ficaram espalhadas por
  // vários grupos: sem isso, quem chega por um atalho (menu rápido, barra
  // inferior, deep link) via o item ativo escondido dentro de um grupo fechado.
  const grupoDaAba = activeBtn ? activeBtn.closest(".sidebar-group") : null;
  document.querySelectorAll(".sidebar-group").forEach(group => {
    const header = group.querySelector(".sidebar-group-header");
    if (!header || header.classList.contains("is-direct")) return;
    const deveExpandir = group === grupoDaAba;
    group.classList.toggle("expanded", deveExpandir);
    group.classList.toggle("collapsed", !deveExpandir);
    header.setAttribute("aria-expanded", deveExpandir ? "true" : "false");
  });

  // Cabeçalhos que são atalho direto (grupo de item único, ex.: Insights IA)
  // também precisam refletir a aba aberta.
  document.querySelectorAll(".sidebar-group-header.is-direct").forEach(h => {
    h.classList.toggle("active", h.dataset.tab === tabName);
  });

  const activePanel = document.getElementById("tab-" + tabName);
  if (activePanel) {
    activePanel.classList.remove("hidden"); // ← garante que hidden seja removido
    activePanel.classList.add("active");
  }

  if (tabName === "configuracoes") {
    inicializarPainelConfiguracoes();
  }

  // Sync bottom nav (#7).
  document.querySelectorAll(".bottom-nav-btn").forEach(b => b.classList.remove("active"));
  document.querySelector(`.bottom-nav-btn[data-tab="${tabName}"]`)?.classList.add("active");

  if (tabName === "dashboard") renderDashboard();
  if (tabName === "historico") renderHistorico();
  if (tabName === "mensal") renderMensal();
  if (tabName === "auditoria") carregarAuditoria();
  if (tabName === "colaboradores") renderizarColaboradores();
  if (tabName === "importar-meta") renderImportarMeta();
  if (tabName === "conferencia-nfe") renderNfCardsGallery();
  if (tabName === "controle-ponto") inicializarAbaPonto();
  if (tabName === "meta-hora-hora") inicializarMetaHoraHora();
  // "hoje" lê os mesmos dados de "meta-hora-hora" (ver atualizarPainelHoje,
  // chamado de dentro de carregarMetaHoraHora) — reaproveita o mesmo init.
  if (tabName === "hoje") inicializarMetaHoraHora();
  if (tabName === "avisos") renderAvisos();
  destacarProdutosAVencer(obterProdutosAVencer());
  // Fecha a sidebar mobile ao selecionar uma aba
  fecharSidebarMobile();
  observarTituloDaSecao(tabName);
  atualizarAoAbrir(tabName);
}

// ==========================================================================
// TÍTULO GRANDE (iOS) / TOP APP BAR COM ELEVAÇÃO (Material)
// --------------------------------------------------------------------------
// Os dois idiomas precisam da mesma informação: o cabeçalho da seção ainda
// está visível? O iOS usa para trocar o título grande pelo título da barra; o
// Material, para levantar a top app bar.
//
// Um único IntersectionObserver, reapontado a cada troca de aba e sempre
// desconectado antes — sem vazamento e sem listener de scroll, que forçaria
// leitura de layout a cada quadro.
// ==========================================================================
let observadorTitulo = null;

function observarTituloDaSecao(tabName) {
  if (observadorTitulo) { observadorTitulo.disconnect(); observadorTitulo = null; }
  document.documentElement.classList.remove("title-collapsed");

  const painel = document.getElementById("tab-" + tabName);
  if (!painel || typeof IntersectionObserver === "undefined") return;

  // Os painéis abrem com .section-header, que serve de sentinela.
  const alvo = painel.querySelector(".section-header");
  if (!alvo) return;

  const alturaBarra = parseInt(
    getComputedStyle(document.documentElement).getPropertyValue("--barra-superior-altura")
  , 10) || 64;

  observadorTitulo = new IntersectionObserver(entradas => {
    document.documentElement.classList.toggle("title-collapsed", !entradas[0].isIntersecting);
  }, { rootMargin: `-${alturaBarra}px 0px 0px 0px`, threshold: 0 });

  observadorTitulo.observe(alvo);
}

// ==========================================================================
// RIPPLE (Material)
// --------------------------------------------------------------------------
// Um único listener delegado no documento, e não um por elemento: o app cria
// botões dinamicamente o tempo todo (tabelas, cards, barra inferior), e
// registrar por elemento significaria reanexar a cada render.
// ==========================================================================
document.addEventListener("pointerdown", e => {
  if (!document.documentElement.classList.contains("idiom-android")) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const alvo = e.target.closest("button, .bottom-nav-btn, .tab-btn, .seg-btn");
  // .notifications-wrapper é excluído de propósito: o ripple exige
  // overflow:hidden no alvo, e isso recortaria o dropdown de notificações.
  if (!alvo || alvo.closest(".notifications-wrapper") || alvo.disabled) return;

  alvo.classList.add("ripple-alvo");
  const r = alvo.getBoundingClientRect();
  const d = Math.max(r.width, r.height);
  const onda = document.createElement("span");
  onda.className = "ripple-efeito";
  onda.style.width = onda.style.height = d + "px";
  onda.style.left = (e.clientX - r.left - d / 2) + "px";
  onda.style.top = (e.clientY - r.top - d / 2) + "px";
  alvo.appendChild(onda);
  onda.addEventListener("animationend", () => onda.remove());
}, { passive: true });

// Ao voltar para a densidade expandida a gaveta perde o sentido: se ficasse
// aberta, apareceria sobreposta à barra lateral já persistente.
document.addEventListener("platformchange", e => {
  if (e.detail && e.detail.density === "expanded") fecharSidebarMobile();
});

// --- Controle da Sidebar Mobile ---
const sidebarEl = document.getElementById("sidebar");
const sidebarOverlayEl = document.getElementById("sidebar-overlay");
const btnHamburger = document.getElementById("btn-menu-hamburger");
const btnCloseSidebar = document.getElementById("btn-close-sidebar");

function abrirSidebarMobile() {
  if (sidebarEl) sidebarEl.classList.add("open");
  if (sidebarOverlayEl) sidebarOverlayEl.classList.add("open");
  // Trava o scroll da página por trás do drawer (Android e iOS) e manda o
  // foco pro botão de fechar, pra quem navega por teclado/leitor de tela.
  document.documentElement.classList.add("sidebar-mobile-open");
  if (btnCloseSidebar) btnCloseSidebar.focus();
}

function fecharSidebarMobile() {
  const estavaAberta = sidebarEl && sidebarEl.classList.contains("open");
  if (sidebarEl) sidebarEl.classList.remove("open");
  if (sidebarOverlayEl) sidebarOverlayEl.classList.remove("open");
  document.documentElement.classList.remove("sidebar-mobile-open");
  // Devolve o foco pro hamburger só se o drawer realmente estava aberto,
  // pra não roubar o foco de outro elemento em cada troca de aba.
  if (estavaAberta && btnHamburger) btnHamburger.focus();
}

if (btnHamburger) btnHamburger.addEventListener("click", abrirSidebarMobile);
if (btnCloseSidebar) btnCloseSidebar.addEventListener("click", fecharSidebarMobile);
if (sidebarOverlayEl) sidebarOverlayEl.addEventListener("click", fecharSidebarMobile);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") fecharSidebarMobile();
});

// Enter ativa o botão principal (.btn-primary) do modal/overlay aberto no
// momento, sem precisar clicar — vale para login, PIN, confirmações
// (showModal/showConfirm) e qualquer outro .modal-overlay visível.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const tag = e.target.tagName;
  if (tag === "TEXTAREA" || tag === "BUTTON" || tag === "A") return;

  // Quando há mais de um overlay visível ao mesmo tempo (ex.: uma confirmação
  // aberta por cima da tela de login), o último no DOM é o que fica
  // visualmente por cima — todos compartilham o mesmo z-index.
  const overlaysVisiveis = Array.from(document.querySelectorAll(".modal-overlay"))
    .filter(o => !o.classList.contains("hidden"));
  const overlayAberto = overlaysVisiveis[overlaysVisiveis.length - 1];
  if (!overlayAberto) return;

  const btnPrincipal = overlayAberto.querySelector(".btn-primary:not(:disabled)");
  if (btnPrincipal) {
    e.preventDefault();
    btnPrincipal.click();
  }
});

// ==========================================================================
// GERENCIADOR GLOBAL DE GESTOS E ATALHOS DE NAVEGAÇÃO
// ==========================================================================

function mostrarToastNavegacao(mensagem) {
  let toastEl = document.getElementById("toast-navegacao-feedback");
  if (!toastEl) {
    toastEl = document.createElement("div");
    toastEl.id = "toast-navegacao-feedback";
    toastEl.className = "toast-nav-badge";
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = mensagem;
  toastEl.classList.add("visible");
  clearTimeout(toastEl._timer);
  toastEl._timer = setTimeout(() => {
    toastEl.classList.remove("visible");
  }, 1800);
}

// Overlays que não podem ser dispensados por "voltar" (login, sessão
// expirada, escolha de unidade): fechá-los deixaria o usuário numa tela vazia.
const OVERLAYS_OBRIGATORIOS = ["login-overlay", "session-overlay", "unit-selection-overlay"];

const SELETOR_OVERLAYS = ".modal-overlay, .modal-confirm, .module-modal";

function overlaysVisiveis(somenteDispensaveis = false) {
  const todos = Array.from(document.querySelectorAll(SELETOR_OVERLAYS));
  if (!somenteDispensaveis) {
    return todos.filter(o => !o.classList.contains("hidden") && getComputedStyle(o).display !== "none");
  }
  // Para o botão voltar do celular: só overlays realmente visíveis (os "filhos"
  // .module-modal/.modal-confirm continuam com display:block mesmo quando o
  // overlay pai está escondido), só o mais externo de cada grupo e nunca os
  // obrigatórios (login, sessão, escolha de unidade).
  return todos.filter(o =>
    o.getClientRects().length > 0 &&
    !o.classList.contains("hidden") &&
    !(o.parentElement && o.parentElement.closest(SELETOR_OVERLAYS)) &&
    !OVERLAYS_OBRIGATORIOS.includes(o.id)
  );
}

function sidebarMobileAberta() {
  return document.documentElement.classList.contains("sidebar-mobile-open") || (typeof sidebarEl !== "undefined" && sidebarEl && sidebarEl.classList.contains("open"));
}

function fecharModalAtivo(somenteDispensaveis = false) {
  const visiveis = overlaysVisiveis(somenteDispensaveis);

  if (visiveis.length > 0) {
    const topoModal = visiveis[visiveis.length - 1];
    const btnFechar = topoModal.querySelector(".btn-secondary, .btn-cancel, [id$='-cancelar'], [id$='-fechar'], .modal-close");
    if (btnFechar) {
      btnFechar.click();
    } else {
      topoModal.classList.add("hidden");
    }
    return true;
  }
  return false;
}

function voltarTelaAnterior(somenteDispensaveis = false) {
  // 1. Fechar modal aberto
  if (fecharModalAtivo(somenteDispensaveis)) {
    mostrarToastNavegacao("✕ Modal Fechado");
    return true;
  }

  // 2. Fechar sidebar mobile se estiver aberta
  if (sidebarMobileAberta()) {
    if (typeof fecharSidebarMobile === "function") fecharSidebarMobile();
    mostrarToastNavegacao("← Menu Fechado");
    return true;
  }

  // 3. Voltar no histórico de abas
  if (typeof tabHistoryStack !== "undefined" && tabHistoryStack && tabHistoryStack.length > 0) {
    const abaAnterior = tabHistoryStack.pop();
    if (typeof ativarTab === "function") {
      ativarTab(abaAnterior, true);
      const btn = document.querySelector(`.tab-btn[data-tab="${abaAnterior}"]`);
      const label = btn ? btn.textContent.trim() : abaAnterior;
      mostrarToastNavegacao(`← Voltou para ${label}`);
      return true;
    }
  }

  return false;
}

// Botão/gesto "voltar" do celular (Android/iOS/PWA): cada camada abaixo vira
// uma entrada de histórico (ver back-handler.js). Ordem do onBack, da mais
// interna à mais externa: modal → menu lateral → histórico de abas. Na aba
// inicial sem nada aberto não bloqueia: voltar sai do site.
const voltarCelular = (typeof BackHandler !== "undefined") ? BackHandler.create({
  getDepth: () =>
    overlaysVisiveis(true).length +
    (sidebarMobileAberta() ? 1 : 0) +
    // O histórico de abas conta como 1 nível: se ainda sobrar aba, o handler repõe a entrada.
    ((typeof tabHistoryStack !== "undefined" && tabHistoryStack.length > 0) ? 1 : 0),
  onBack: () => { voltarTelaAnterior(true); },
}) : null;

if (voltarCelular) {
  let agendado = false;
  const agendarSync = () => {
    if (agendado) return;
    agendado = true;
    requestAnimationFrame(() => { agendado = false; voltarCelular.sync(); });
  };
  // Modais, menu lateral e abas mudam por classe/estilo: um observador central
  // evita ter que avisar o hook em cada ponto que abre ou fecha uma tela.
  new MutationObserver(agendarSync).observe(document.documentElement, {
    subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden"],
  });
  agendarSync();
}

// Atalhos globais de teclado (Backspace, Escape, Alt + Seta, Ctrl + K)
document.addEventListener("keydown", (e) => {
  const target = e.target;
  const isInput = target && (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );

  // Esc -> Volta a tela ou fecha modal
  if (e.key === "Escape") {
    if (voltarTelaAnterior()) {
      e.preventDefault();
    }
    return;
  }

  // Backspace -> Volta a tela/modal somente se NÃO estiver digitando em campo de texto
  if (e.key === "Backspace" && !isInput) {
    if (voltarTelaAnterior()) {
      e.preventDefault();
    }
    return;
  }

  // Alt + Seta Esquerda -> Voltar tela
  if (e.altKey && e.key === "ArrowLeft") {
    if (voltarTelaAnterior()) {
      e.preventDefault();
    }
    return;
  }

  // Ctrl + K ou Cmd + K -> Foco na busca rápida
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    const campoBusca = document.querySelector("input[type='search'], #search-input, .input-busca, #filtro-busca, input[placeholder*='Buscar'], input[placeholder*='buscar']");
    if (campoBusca) {
      e.preventDefault();
      campoBusca.focus();
      if (campoBusca.select) campoBusca.select();
      mostrarToastNavegacao("🔍 Busca Rápida");
    }
    return;
  }
});

// Gestos Touch e Interações de Tela (Swipe horizontal, Double-Tap no Topo, Backdrop Click)
(function inicializarGestosNavegacao() {
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;

  document.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    touchStartTime = Date.now();
  }, { passive: true });

  document.addEventListener("touchend", (e) => {
    if (e.changedTouches.length !== 1) return;
    const touch = e.changedTouches[0];
    const deltaX = touch.clientX - touchStartX;
    const deltaY = touch.clientY - touchStartY;
    const duration = Date.now() - touchStartTime;

    // Ignora se o toque demorou muito (> 600ms) ou se o movimento vertical foi acentuado (> 70px)
    if (duration > 600 || Math.abs(deltaY) > 70) return;

    // Ignora gestos que iniciam em elementos de scroll horizontal (tabelas, carrosséis)
    const target = e.target;
    if (target && target.closest && target.closest(".no-swipe, .carousel, table, .overflow-x-auto, [data-no-swipe]")) {
      return;
    }

    // Arraste da esquerda para a direita (Swipe Right) -> Voltar Tela
    if (deltaX > 90) {
      // Passa pelo histórico do navegador (mesmo caminho do botão voltar do
      // aparelho); sem entradas, cai no comportamento antigo.
      if (!(voltarCelular && voltarCelular.back())) voltarTelaAnterior(true);
    }
  }, { passive: true });

  // Fechar modais ao clicar no fundo escurecido (overlay backdrop)
  document.addEventListener("click", (e) => {
    if (e.target && e.target.classList && e.target.classList.contains("modal-overlay")) {
      e.target.classList.add("hidden");
      mostrarToastNavegacao("✕ Modal Fechado");
    }
  });

  // Toque duplo no cabeçalho para rolar ao topo (Scroll to Top)
  document.addEventListener("DOMContentLoaded", () => {
    const headers = document.querySelectorAll("header, .app-header, .topbar, .navbar, .sidebar-mobile-header");
    headers.forEach(header => {
      let lastTap = 0;
      header.addEventListener("touchend", (e) => {
        const currentTime = Date.now();
        const tapLength = currentTime - lastTap;
        if (tapLength < 300 && tapLength > 0) {
          window.scrollTo({ top: 0, behavior: "smooth" });
          mostrarToastNavegacao("⬆ Topo da Página");
          e.preventDefault();
        }
        lastTap = currentTime;
      });
    });
  });
})();


// Toggle expandir/colapsar grupos da sidebar (Acordeão: abrir um grupo
// recolhe automaticamente os demais, evitando uma sidebar gigante quando
// vários grupos ficam abertos ao mesmo tempo).
document.querySelectorAll(".sidebar-group-header").forEach(header => {
  header.addEventListener("click", () => {
    // Grupo de item único (ex.: Insights IA): o cabeçalho vira atalho direto —
    // abre a aba no primeiro clique, sem acordeão.
    if (header.dataset.tab) {
      ativarTab(header.dataset.tab);
      return;
    }

    const group = header.closest(".sidebar-group");
    if (!group) return;
    const isExpanded = group.classList.contains("expanded");

    document.querySelectorAll(".sidebar-group.expanded").forEach(outroGrupo => {
      if (outroGrupo === group) return;
      outroGrupo.classList.remove("expanded");
      outroGrupo.classList.add("collapsed");
      const outroHeader = outroGrupo.querySelector(".sidebar-group-header");
      if (outroHeader) outroHeader.setAttribute("aria-expanded", "false");
    });

    if (isExpanded) {
      group.classList.remove("expanded");
      group.classList.add("collapsed");
      header.setAttribute("aria-expanded", "false");
    } else {
      group.classList.remove("collapsed");
      group.classList.add("expanded");
      header.setAttribute("aria-expanded", "true");
    }
  });
});


document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    ativarTab(btn.dataset.tab);
  });
});

// --- Menu rápido (barra mobile), curado por perfil ---
// Substitui a filtragem da barra mobile por
// tabsPermitidas: cada perfil tem sua própria lista (QUICK_MENU_POR_ROLE),
// então os botões apontam direto pro alvo certo, sem precisar "adivinhar".
function renderMenuRapido() {
  const itens = QUICK_MENU_POR_ROLE[currentUser.role] || [];

  const criarBotao = (item, classe) => {
    const btn = document.createElement("button");
    btn.className = classe;
    btn.dataset.tab = item.tab;
    btn.addEventListener("click", () => {
      ativarTab(item.tab);
      // "Envelopes" (Owner) e "Painel" (dashboard) apontam pro MESMO tab —
      // a gestão de retirada em lote mora dentro do Dashboard, não tem aba
      // própria. scrollTo é o que faz os dois botões parecerem destinos
      // diferentes: um cai no topo, o outro pula direto pra seção certa.
      if (item.scrollTo) {
        requestAnimationFrame(() => {
          document.getElementById(item.scrollTo)?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
    });
    return btn;
  };

  // A barra inferior recebe no máximo 5 destinos + "Mais"; o menu lateral
  // tem a lista inteira. O perfil consultora_dashboard tem 9
  // atalhos, e nove destinos numa barra de 390px dão ~43px cada — abaixo do
  // mínimo de toque das duas plataformas (44pt na HIG, 48dp no Material) e
  // muito além do limite de destinos que ambas recomendam. "Mais" abre a
  // gaveta, que já contém todos os itens.
  //
  // 5, e não os 4 de antes, porque é o que o design mobile publicado usa para
  // o operador (Hoje · Caixa · NF-e · Inventário · Ponto) e o que as duas
  // plataformas ainda admitem: 5 destinos em 390px dão 78px cada, folgado
  // sobre os 44pt da HIG e os 48dp do Material. 6 já não daria.
  const NAV_MAX = 5;
  const bottomNav = document.getElementById("bottom-nav");
  if (bottomNav) {
    bottomNav.innerHTML = "";
    const cabem = itens.length > NAV_MAX ? itens.slice(0, NAV_MAX) : itens;
    cabem.forEach(item => {
      const btn = criarBotao(item, "bottom-nav-btn");
      btn.setAttribute("aria-label", item.label);
      btn.innerHTML = `<span class="nav-icon">${svgIcon(item.icon)}</span><span class="nav-rotulo">${item.curto || item.label}</span>`;
      bottomNav.appendChild(btn);
    });
    if (itens.length > NAV_MAX) {
      const btnMais = document.createElement("button");
      btnMais.className = "bottom-nav-btn";
      btnMais.type = "button";
      btnMais.setAttribute("aria-label", "Mais opções de navegação");
      btnMais.innerHTML = `<span class="nav-icon"><svg class="ico-svg" aria-hidden="true"><use href="#ico-ellipsis"></use></svg></span><span class="nav-rotulo">Mais</span>`;
      btnMais.addEventListener("click", abrirSidebarMobile);
      bottomNav.appendChild(btnMais);
    }
  }
}

// FAB — abre tab de registro (#7)
document.getElementById("fab-novo-registro").addEventListener("click", () => {
  ativarTab("registro");
  window.scrollTo({ top: 0, behavior: "smooth" });
});

// Navegação por teclado nas tabs (seta esquerda/direita)
const tabsContainer = document.querySelector(".tabs") || document.querySelector(".sidebar-nav");
if (tabsContainer) {
  tabsContainer.addEventListener("keydown", e => {
    const visibleTabs = [...document.querySelectorAll(".tab-btn:not(.hidden)")];
    const currentIndex = visibleTabs.indexOf(document.activeElement);
    if (currentIndex === -1) return;
    let newIndex = currentIndex;
    if (e.key === "ArrowRight") newIndex = (currentIndex + 1) % visibleTabs.length;
    else if (e.key === "ArrowLeft") newIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length;
    else return;
    e.preventDefault();
    visibleTabs[newIndex].focus();
    ativarTab(visibleTabs[newIndex].dataset.tab);
  });
}

// --- Form: tipo operação (Cacau Show) ---
document.querySelectorAll("#tipo-operacao .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#tipo-operacao .seg-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    tipoOperacaoSelecionado = btn.dataset.value;
    atualizarCamposPorOperacao();
  });
});


function atualizarCamposPorOperacao() {
  const fieldEnvelope = document.getElementById("field-valor-envelope");
  const valorEnvelopeInput = document.getElementById("valor-envelope");
  const fieldFaturado = document.getElementById("field-valor-faturado");
  const valorFaturadoInput = document.getElementById("valor-faturado");
  const fieldSangria = document.getElementById("field-sangria");
  const fotoHint = document.getElementById("foto-hint");

  if (tipoOperacaoSelecionado === "Abertura") {
    fieldEnvelope.classList.add("hidden");
    valorEnvelopeInput.required = false;
    fieldFaturado.classList.add("hidden");
    valorFaturadoInput.required = false;
    fieldSangria.classList.add("hidden");
    document.getElementById("field-sangria-motivo").classList.add("hidden");
    fotoHint.textContent = "(não necessário na abertura)";
  } else {
    fieldEnvelope.classList.remove("hidden");
    valorEnvelopeInput.required = true;
    fieldFaturado.classList.remove("hidden");
    valorFaturadoInput.required = true;
    fieldSangria.classList.remove("hidden");
    fotoHint.textContent = "(Obrigatório no fechamento) *";
    atualizarSangriaMotivo();
  }
  sugerirFundoCaixa();
}

function atualizarSangriaMotivo() {
  const valor = parseMoeda(document.getElementById("sangria").value);
  const field = document.getElementById("field-sangria-motivo");
  const mostrar = tipoOperacaoSelecionado === "Fechamento" && !isNaN(valor) && valor > 0.01;
  field.classList.toggle("hidden", !mostrar);
  if (!mostrar) {
    document.getElementById("sangria-motivo").value = "";
  }
}
document.getElementById("sangria").addEventListener("input", atualizarSangriaMotivo);


// --- Sugestão automática de Fundo de Caixa (Cacau Show) ---
// Só faz sentido na Abertura (carregar o fundo do fechamento anterior). No
// Fechamento a pessoa precisa CONTAR o dinheiro físico que sobra no caixa —
// herdar aqui o valor sugerido da abertura mascararia uma sobra/falta real
// (ver relato de fundo de fechamento idêntico ao da abertura no mesmo dia).
function sugerirFundoCaixa() {
  const loja = document.getElementById("loja").value;
  const fundoInput = document.getElementById("fundo-caixa");
  const hint = document.getElementById("fundo-caixa-hint");

  if (tipoOperacaoSelecionado !== "Abertura") {
    hint.classList.add("hidden");
    if (fundoInput.dataset.autoPreenchido === "1") {
      fundoInput.value = "";
      delete fundoInput.dataset.autoPreenchido;
    }
    return;
  }

  const ultimo = [...registros]
    .filter(r => r.loja === loja)
    .sort((a, b) => new Date(b.dataOperacao) - new Date(a.dataOperacao))[0];

  if (loja && ultimo) {
    if (!fundoInput.value) {
      let val = ultimo.fundoCaixa.toFixed(2).replace(".", ",");
      val = val.replace(/(\d)(?=(\d{3})+(?!\d))/g, "$1.");
      fundoInput.value = val;
      fundoInput.dataset.autoPreenchido = "1";
    }
    hint.textContent = `Preenchido com o último fundo de caixa registrado em ${loja} (${formatBRL(ultimo.fundoCaixa)}). Edite se for diferente.`;
    hint.classList.remove("hidden");
  } else {
    hint.classList.add("hidden");
  }
}
document.getElementById("loja").addEventListener("change", sugerirFundoCaixa);
document.getElementById("fundo-caixa").addEventListener("input", function () {
  delete this.dataset.autoPreenchido;
});


// --- Tags de Observação (#14) ---
// --- Foto ---
const fotoInput = document.getElementById("foto-envelope");
const fotoPreviewWrap = document.getElementById("foto-preview-wrap");
const fotoPreview = document.getElementById("foto-preview");

fotoInput.addEventListener("change", async () => {
  const file = fotoInput.files[0];
  if (!file) return;
  try {
    // Preset "documento": WebP (fallback JPEG), lado maior 2200px — o
    // comprovante do envelope precisa continuar legível.
    const r = await UploadUtils.prepareUploadDataUrl(file, "documento");
    fotoDataUrl = r.dataUrl;
    fotoPreview.src = fotoDataUrl;
    fotoPreviewWrap.classList.remove("hidden");
  } catch (err) {
    console.error("Erro ao processar foto do envelope:", err);
    showToast("Não foi possível processar a foto. Tente outra imagem.", "erro");
  }
});

document.getElementById("foto-remover").addEventListener("click", () => {
  fotoDataUrl = null;
  fotoInput.value = "";
  fotoPreviewWrap.classList.add("hidden");
});

function setAgora(inputEl) {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  inputEl.value = now.toISOString().slice(0, 16);
}
setAgora(document.getElementById("data-operacao"));

// --- Validação Visual em Tempo Real ---
function validarValoresTempoReal(fundoId, envelopeId, errorFundoId, errorEnvelopeId) {
  const fundoInput = document.getElementById(fundoId);
  const envelopeInput = document.getElementById(envelopeId);
  const errFundo = document.getElementById(errorFundoId);
  const errEnvelope = document.getElementById(errorEnvelopeId);

  if (!fundoInput || !envelopeInput) return;

  function check() {
    const isCacauShow = document.querySelector(`#tipo-operacao .seg-btn.active`) !== null;
    let tipo = "";
    if (isCacauShow) tipo = document.querySelector(`#tipo-operacao .seg-btn.active`)?.dataset.value;

    if (tipo !== "Fechamento") {
      envelopeInput.classList.remove("input-error");
      if (errEnvelope) errEnvelope.classList.add("hidden");
      return;
    }

    const fundo = parseMoeda(fundoInput.value);
    const env = parseMoeda(envelopeInput.value);

    if (fundoInput.value && envelopeInput.value) {
      // Alerta se envelope for < 30% do fundo (quebra muito alta ou esquecimento de venda)
      if (env < (fundo * 0.3) && env !== 0) {
        envelopeInput.classList.add("input-error");
        if (errEnvelope) {
          errEnvelope.textContent = "Alerta: Valor do envelope anormalmente baixo comparado ao fundo.";
          errEnvelope.classList.remove("hidden");
        }
      } else {
        envelopeInput.classList.remove("input-error");
        if (errEnvelope) errEnvelope.classList.add("hidden");
      }
    }
  }

  fundoInput.addEventListener("input", check);
  envelopeInput.addEventListener("input", check);
}

validarValoresTempoReal("fundo-caixa", "valor-envelope", "fundo-caixa-error", "valor-envelope-error");

// --- Submit ---
document.getElementById("form-registro").addEventListener("submit", async e => {
  e.preventDefault();

  const btnSubmit = document.querySelector("#form-registro button[type='submit']");

  const consultor = document.getElementById("consultor").value;
  const loja = document.getElementById("loja").value;
  const dataOperacao = document.getElementById("data-operacao").value;
  const fundoCaixaRaw = document.getElementById("fundo-caixa").value;
  const valorEnvelopeRaw = document.getElementById("valor-envelope").value;
  const valorFaturadoRaw = document.getElementById("valor-faturado").value;
  const sangriaRaw = document.getElementById("sangria").value;
  const sangriaMotivo = document.getElementById("sangria-motivo").value.trim();
  const observacoes = document.getElementById("observacoes").value;

  limparErrosInline("");

  let temErro = false;
  let primeiroInvalido = null;

  function marcarErro(inputEl, errorEl) {
    if (inputEl) {
      inputEl.classList.add("input-error");
      if (!primeiroInvalido) primeiroInvalido = inputEl;
    }
    if (errorEl) errorEl.classList.remove("hidden");
    temErro = true;
  }

  if (!consultor) {
    marcarErro(document.getElementById("consultor"), document.getElementById("consultor-error"));
  }
  if (!loja) {
    marcarErro(document.getElementById("loja"), document.getElementById("loja-error"));
  }
  if (!tipoOperacaoSelecionado) {
    marcarErro(document.getElementById("tipo-operacao"), document.getElementById("tipo-operacao-error"));
  }
  if (!dataOperacao) {
    marcarErro(document.getElementById("data-operacao"), document.getElementById("data-operacao-error"));
  }
  if (fundoCaixaRaw === "" || isNaN(parseMoeda(fundoCaixaRaw))) {
    marcarErro(document.getElementById("fundo-caixa"), document.getElementById("fundo-caixa-error"));
  }
  if (tipoOperacaoSelecionado === "Fechamento") {
    if (valorEnvelopeRaw === "" || isNaN(parseMoeda(valorEnvelopeRaw))) {
      marcarErro(document.getElementById("valor-envelope"), document.getElementById("valor-envelope-error"));
    }
    if (valorFaturadoRaw === "" || isNaN(parseMoeda(valorFaturadoRaw))) {
      marcarErro(document.getElementById("valor-faturado"), document.getElementById("valor-faturado-error"));
    }
    if (sangriaRaw !== "" && isNaN(parseMoeda(sangriaRaw))) {
      marcarErro(document.getElementById("sangria"), document.getElementById("sangria-error"));
    }
    if (sangriaRaw !== "" && !isNaN(parseMoeda(sangriaRaw)) && parseMoeda(sangriaRaw) > 0.01 && !sangriaMotivo) {
      marcarErro(document.getElementById("sangria-motivo"), document.getElementById("sangria-motivo-error"));
    }
    if (!fotoDataUrl) {
      marcarErro(document.getElementById("foto-envelope"), document.getElementById("foto-envelope-error"));
    }
  }

  if (temErro) {
    if (primeiroInvalido) primeiroInvalido.focus();
    showToast("Por favor, preencha todos os campos obrigatórios corretamente.", "erro");
    return;
  }

  const fundoCaixa = parseMoeda(fundoCaixaRaw);
  const valorEnvelope = parseMoeda(valorEnvelopeRaw);
  const valorFaturado = tipoOperacaoSelecionado === "Fechamento" ? parseMoeda(valorFaturadoRaw) : null;
  const sangria = tipoOperacaoSelecionado === "Fechamento" && sangriaRaw !== "" ? parseMoeda(sangriaRaw) : null;
  const sangriaMotivoFinal = sangria !== null && sangria > 0.01 ? sangriaMotivo : null;

  const duplicado = loja !== "Venda Direta" && registros.some(r =>
    r.loja === loja &&
    r.tipoOperacao === tipoOperacaoSelecionado &&
    mesmoDia(r.dataOperacao, dataOperacao)
  );
  if (duplicado) {
    showToast(`Já existe um registro de ${tipoOperacaoSelecionado} para ${loja} nesse dia.`, "erro");
    return;
  }

  setLoading(btnSubmit, true);

  const registro = {
    id: uid(),
    consultor,
    loja,
    tipoOperacao: tipoOperacaoSelecionado,
    dataOperacao: new Date(dataOperacao).toISOString(),
    fundoCaixa,
    valorEnvelope: tipoOperacaoSelecionado === "Fechamento" ? valorEnvelope : null,
    valorFaturado,
    sangria,
    sangriaMotivo: sangriaMotivoFinal,
    observacoes: observacoes || null,
    fotoEnvelope: tipoOperacaoSelecionado === "Fechamento" ? fotoDataUrl : null,
    status: tipoOperacaoSelecionado === "Fechamento" ? "aguardando_retirada" : "aberto",
    dataRetirada: null,
    retiradoPor: null,
    confirmadoPorApp: null,
    autorizadoPor: null,
    mensagemGerada: false,
    criadoEm: new Date().toISOString(),
  };

  // Se salvar na API com sucesso, adicionamos localmente e atualizamos.
  const apiSalvo = await salvarRegistroAPI(registro);
  if (apiSalvo && (!currentUser || !currentUser.nome || !currentUser.nome.includes("Treinamento")) && !registros.some(r => r.id === registro.id)) {
    registros.push(registro);
  }

  setLoading(btnSubmit, false);
  showToast("Registro salvo com sucesso!", "sucesso");
  localStorage.removeItem("rascunho_registro_caixa");
  await showModal(`Seu registro de ${tipoOperacaoSelecionado} para a operação ${loja} foi realizado com sucesso!`, { icon: "✅", title: "Registro Salvo" });

  // === RECONCILIAÇÃO ABERTURA ↔ FECHAMENTO (#8) ===
  if (tipoOperacaoSelecionado === "Abertura") {
    const ultimoFechamento = [...registros]
      .filter(r => r.loja === loja && r.tipoOperacao === "Fechamento")
      .sort((a, b) => new Date(b.dataOperacao) - new Date(a.dataOperacao))[0];

    if (ultimoFechamento && ultimoFechamento.fundoCaixa !== undefined) {
      const diff = fundoCaixa - ultimoFechamento.fundoCaixa;
      if (Math.abs(diff) > 0.01) {
        showModal(
          `Divergência detectada! O fundo de caixa desta abertura (${formatBRL(fundoCaixa)}) difere do último fechamento de ${loja} (${formatBRL(ultimoFechamento.fundoCaixa)}). Diferença: ${formatBRL(Math.abs(diff))} (${diff > 0 ? 'a mais' : 'a menos'}).`,
          { icon: "⚠️", title: "Divergência de Fundo de Caixa", btnText: "Entendido" }
        );
        // A notificação por email de divergência é disparada pelo servidor em
        // POST /api/registros (com base no último Fechamento salvo no banco),
        // não daqui — evita duplicar o email com dados possivelmente
        // desatualizados no `registros` local do cliente.
      }
    }
  }

  e.target.reset();
  document.querySelectorAll("#tipo-operacao .seg-btn").forEach(b => b.classList.remove("active"));
  tipoOperacaoSelecionado = null;
  fotoDataUrl = null;
  fotoPreviewWrap.classList.add("hidden");
  atualizarCamposPorOperacao();
  setAgora(document.getElementById("data-operacao"));
  document.getElementById("fundo-caixa-hint").classList.add("hidden");
  if (currentUser.role !== "owner") {
    document.getElementById("consultor").value = currentUser.nome;
  }

  if (registro.tipoOperacao === "Fechamento") {
    const METAS_VALIDAS_MSG = ["diaria", "manual"];
    const metaHoje = await buscarMetaDiaLoja(loja, dataOperacao.slice(0, 10));
    registro._metaDiaria = (metaHoje && METAS_VALIDAS_MSG.includes(metaHoje.origem)) ? metaHoje.valor : null;
  }

  mostrarGeradorMensagem(registro);
});


// --- Gerador de Mensagem WhatsApp (Cacau Show) ---
function mensagemAviso(r) {
  if (r.tipoOperacao === "Abertura") {
    return (
      `🔔 Abertura de Caixa - Cacau Show\n` +
      `Operação: ${r.loja}\n` +
      `Consultor: ${r.consultor}\n` +
      `Data: ${formatDataHora(r.dataOperacao)}\n` +
      `Fundo de Caixa: ${formatBRL(r.fundoCaixa)}`
    );
  }
  let pctMetaLinha;
  if (r._metaDiaria) {
    const pct = (r.valorFaturado / r._metaDiaria) * 100;
    pctMetaLinha = `📊 ${pct.toFixed(1)}% da meta`;
  } else {
    pctMetaLinha = `📊 Meta não configurada`;
  }
  return (
    `🔔 Fechamento de Caixa - Cacau Show\n` +
    `Operação: ${r.loja}\n` +
    `Consultor: ${r.consultor}\n` +
    `Data: ${formatDataHora(r.dataOperacao)}\n` +
    `Fundo de Caixa: ${formatBRL(r.fundoCaixa)}\n` +
    `Valor do Envelope: ${formatBRL(r.valorEnvelope)}\n` +
    `Valor Faturado: ${formatBRL(r.valorFaturado)}\n` +
    (r.sangria ? `Sangria: ${formatBRL(r.sangria)}${r.sangriaMotivo ? ` (${r.sangriaMotivo})` : ""}\n` : "") +
    pctMetaLinha
  );
}

function mostrarGeradorMensagem(registro) {
  const banner = document.getElementById("aviso-banner");
  const textarea = document.getElementById("aviso-texto");
  const status = document.getElementById("aviso-status");
  const linkBtn = document.getElementById("btn-abrir-whatsapp");

  textarea.value = mensagemAviso(registro);
  status.classList.add("hidden");

  const linkGrupoLoja = WHATSAPP_GRUPOS[registro.loja];

  linkBtn.href = linkGrupoLoja
    ? linkGrupoLoja
    : `https://wa.me/?text=${encodeURIComponent(mensagemAviso(registro))}`;

  async function marcarGerado() {
    registro.mensagemGerada = true;
    await atualizarRegistroAPI(registro.id, { mensagemGerada: true });
    status.classList.remove("hidden");
  }

  document.getElementById("btn-copiar-mensagem").onclick = async () => {
    try {
      await navigator.clipboard.writeText(textarea.value);
    } catch (_e) {
      textarea.select();
      document.execCommand("copy");
    }
    await marcarGerado();
  };

  linkBtn.onclick = async () => await marcarGerado();

  banner.classList.remove("hidden");
  banner.scrollIntoView({ behavior: "smooth", block: "start" });
}

const DIAS_SEMANA_PT = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];

function dataHojeStr() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function nomeDiaSemanaPorData(dataStr) {
  // "YYYY-MM-DD" interpretado como data local (evita o desvio de fuso do
  // construtor `new Date("YYYY-MM-DD")`, que assume UTC).
  const [ano, mes, dia] = dataStr.split("-").map(Number);
  return DIAS_SEMANA_PT[new Date(ano, mes - 1, dia).getDay()];
}


// --- Notificações System ---
// obterNotificacoesPendentes() (owner-only, envelopes de todas as unidades)
// foi substituída por obterAvisosPendentes() — mesma lógica, generalizada
// por perfil, mais adiante no arquivo, perto de renderAvisos(). Uma função
// só, pra badge do sino e a aba "Avisos" nunca discordarem sobre o que está
// pendente.

function atualizarNotificacoes() {
  const btnNotif = document.getElementById("btn-notificacoes");
  const badgeNotif = document.getElementById("notificacao-badge");
  const dropdown = document.getElementById("notifications-dropdown");
  const list = document.getElementById("notifications-list");

  if (!btnNotif || !badgeNotif) return;

  // O sino era exclusivo do Owner (só ele via envelope aguardando retirada
  // de todas as unidades). Agora que existe a aba "Avisos" para todo mundo
  // — cada perfil com o próprio recorte, ver obterAvisosPendentes() — o
  // sino também é universal; só o conteúdo pendente muda por perfil.
  if (!currentUser) {
    btnNotif.classList.add("hidden");
    if (dropdown) dropdown.classList.add("hidden");
    return;
  }

  btnNotif.classList.remove("hidden");

  const pendentes = obterAvisosPendentes();
  
  // Obter IDs já lidos de localStorage
  let lidas = [];
  try {
    lidas = JSON.parse(localStorage.getItem("notificacoes_lidas")) || [];
  } catch (e) {
    lidas = [];
  }

  // Filtrar apenas as pendências que ainda não foram marcadas como lidas
  const unreadCount = pendentes.filter(p => !lidas.includes(p.id)).length;

  const aVencer = obterProdutosAVencer();
  destacarProdutosAVencer(aVencer);
  const total = unreadCount + aVencer.length;

  if (total > 0) {
    badgeNotif.textContent = total;
    badgeNotif.classList.remove("hidden");
  } else {
    badgeNotif.classList.add("hidden");
  }

  // Renderizar a lista (limitado às últimas 7)
  if (list) {
    list.innerHTML = "";
    const ultimasSete = pendentes.slice(0, 7);

    if (ultimasSete.length === 0) {
      list.innerHTML = `
        <div class="notification-empty">
          <svg class="ico-svg" aria-hidden="true"><use href="#ico-bell-slash"></use></svg>
          Nenhuma pendência recente
        </div>
      `;
    } else {
      ultimasSete.forEach(p => {
        const isUnread = !lidas.includes(p.id);
        const item = document.createElement("div");
        item.className = `notification-item${isUnread ? " unread" : ""}`;
        item.dataset.id = p.id;
        
        // Formatar data
        let dataFormatada = "";
        try {
          dataFormatada = new Date(p.data).toLocaleDateString("pt-BR", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric"
          });
        } catch(e) {
          dataFormatada = p.data;
        }

        const origemClass = p.origem === "Cacau Show" ? "cacau" : "faca";
        const valorFormatado = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(p.valor);

        item.innerHTML = `
          <div class="notification-meta">
            <span class="notification-origin ${origemClass}">${p.origem}</span>
            <span class="notification-date">${dataFormatada}</span>
          </div>
          <div class="notification-title">${p.loja}</div>
          <div class="notification-desc">${valorFormatado} • Reg. por ${p.consultor}</div>
        `;

        item.addEventListener("click", () => {
          if (isUnread) {
            marcarComoLida(p.id);
          }
        });

        list.appendChild(item);
      });
    }
  }
}

function marcarComoLida(id) {
  let lidas = [];
  try {
    lidas = JSON.parse(localStorage.getItem("notificacoes_lidas")) || [];
  } catch (e) {}

  if (!lidas.includes(id)) {
    lidas.push(id);
    localStorage.setItem("notificacoes_lidas", JSON.stringify(lidas));
    atualizarNotificacoes();
  }
}

function marcarTodasComoLidas() {
  const pendentes = obterAvisosPendentes();
  let lidas = [];
  try {
    lidas = JSON.parse(localStorage.getItem("notificacoes_lidas")) || [];
  } catch (e) {}

  pendentes.forEach(p => {
    if (!lidas.includes(p.id)) {
      lidas.push(p.id);
    }
  });

  localStorage.setItem("notificacoes_lidas", JSON.stringify(lidas));
  atualizarNotificacoes();
}

// Configurar Event Listeners das notificações
function inicializarNotificacoesListeners() {
  const btnNotif = document.getElementById("btn-notificacoes");
  const dropdown = document.getElementById("notifications-dropdown");
  const btnMarcarLidas = document.getElementById("btn-marcar-todas-lidas");

  // O sino agora abre a aba "Avisos" (página cheia, com o mesmo texto que a
  // Avisos tem) em vez do dropdown: em 390px de tela um menu suspenso não
  // tem onde crescer. O dropdown em si (markup + população da lista) fica
  // como está, só não é mais alcançável por clique — não vale a pena
  // remover o HTML/JS dele agora e arriscar quebrar algo que não está sendo
  // testado nesta leva.
  if (btnNotif) {
    btnNotif.onclick = (e) => {
      e.stopPropagation();
      ativarTab("avisos");
    };
  }

  if (btnMarcarLidas) {
    btnMarcarLidas.onclick = (e) => {
      e.stopPropagation();
      marcarTodasComoLidas();
    };
  }

  const btnAvisosMarcarLidas = document.getElementById("btn-avisos-marcar-lidas");
  if (btnAvisosMarcarLidas) {
    btnAvisosMarcarLidas.onclick = () => {
      marcarTodasComoLidas();
      renderAvisos();
    };
  }

  // Fechar ao clicar fora
  document.addEventListener("click", (e) => {
    if (dropdown && !dropdown.classList.contains("hidden")) {
      if (!dropdown.contains(e.target) && e.target !== btnNotif) {
        dropdown.classList.add("hidden");
      }
    }
  });
}

// --- Dashboard ---

function renderDashboard() {
  const filtroLoja = document.getElementById("filtro-loja-pendentes").value;
  const pendentes = registros.filter(r => r.status === "aguardando_retirada" && (Number(r.valorEnvelope) || 0) > 0);

  // --- Atualizar Badge de Notificação (Pendências) ---
  atualizarNotificacoes();



  const cardsWrap = document.getElementById("cards-lojas");
  cardsWrap.innerHTML = "";
  let totalGeral = 0;

  LOJAS.forEach(loja => {
    const doLoja = pendentes.filter(r => r.loja === loja);
    const total = doLoja.reduce((s, r) => s + (Number(r.valorEnvelope) || 0), 0);
    totalGeral += total;
    const maisAntigo = doLoja.reduce((max, r) => {
      const dias = diffDias(r.dataOperacao);
      return dias > max ? dias : max;
    }, 0);
    const emRisco = maisAntigo >= RISCO_DIAS && doLoja.length > 0;

    const card = document.createElement("div");
    card.className = "loja-card" + (emRisco ? " alerta" : "");
    card.style.setProperty("--op-cor", opCor(loja));
    card.innerHTML = `
      <h4>${opLabel(loja)}</h4>
      <div class="valor">${formatBRL(total)}</div>
      <div class="meta">
        <span>${doLoja.length} envelope(s)</span>
        <span>${doLoja.length ? maisAntigo + "d mais antigo" : "—"}</span>
      </div>
      ${emRisco ? `<span class="badge-alerta">⚠ Retirada atrasada</span>` : ""}
    `;
    cardsWrap.appendChild(card);
  });

  document.getElementById("dash-total-geral").textContent = formatBRL(totalGeral) + " em trânsito";


  function atualizarBatchBarPendentes(filtrados) {
    const bar = document.getElementById("batch-actions-pendentes");
    const countInfo = document.getElementById("batch-count-info");
    const selectAllCheckbox = document.getElementById("select-all-pendentes");

    if (!bar) return;

    if (selecionadosPendentes.size > 0) {
      bar.classList.remove("hidden");
      const selecionadosList = filtrados.filter(r => selecionadosPendentes.has(String(r.id)));
      const totalValor = selecionadosList.reduce((s, r) => s + (Number(r.valorEnvelope) || 0), 0);
      countInfo.textContent = `${selecionadosPendentes.size} envelope(s) selecionado(s) (${formatBRL(totalValor)})`;
    } else {
      bar.classList.add("hidden");
    }

    if (selectAllCheckbox) {
      selectAllCheckbox.checked = filtrados.length > 0 && filtrados.every(r => selecionadosPendentes.has(String(r.id)));
      selectAllCheckbox.indeterminate = selecionadosPendentes.size > 0 && !selectAllCheckbox.checked;
    }
  }

  const filtrados = filtroLoja ? pendentes.filter(r => r.loja === filtroLoja) : pendentes;
  const tbody = document.querySelector("#tabela-pendentes tbody");
  tbody.innerHTML = "";

  const podeRetirar = RETIRADA_PERMITIDA.includes(currentUser.nome);

  // Limpar IDs selecionados que não estão mais na lista de filtrados
  const idsFiltrados = new Set(filtrados.map(r => String(r.id)));
  selecionadosPendentes = new Set([...selecionadosPendentes].map(String).filter(id => idsFiltrados.has(id)));

  filtrados
    .sort((a, b) => new Date(b.dataOperacao) - new Date(a.dataOperacao))
    .forEach(r => {
      const dias = diffDias(r.dataOperacao);
      const risco = dias >= RISCO_DIAS;
      const isSelected = selecionadosPendentes.has(String(r.id));
      const tr = document.createElement("tr");
      if (isSelected) tr.classList.add("selected-row");

      tr.innerHTML = `
        <td style="text-align: center;">
          ${podeRetirar ? `<input type="checkbox" class="chk-pendente" data-id="${escapeHtml(r.id)}" ${isSelected ? "checked" : ""}>` : ""}
        </td>
        <td>${opChip(r.loja)}</td>
        <td>${escapeHtml(r.consultor)}</td>
        <td>${formatDataHora(r.dataOperacao)}</td>
        <td>${formatBRL(r.valorEnvelope)}</td>
        <td><span class="dias-badge ${risco ? "risco" : ""}">${dias}d</span></td>
        <td>${fotoCelula(r)}</td>
        <td>${avisoCelula(r)}</td>
        <td>${podeRetirar
          ? `<button class="btn-retirar" data-id="${escapeHtml(r.id)}">Marcar retirado</button>`
          : `<span class="retirada-bloqueada">🔒 Só Bruno, Isabella ou Alexandra</span>`}</td>
      `;
      tbody.appendChild(tr);
    });

  atualizarBatchBarPendentes(filtrados);
  renderPendentesCards(filtrados, podeRetirar);

  document.getElementById("pendentes-vazio").classList.toggle("hidden", filtrados.length > 0);

  // Checkbox Select All Listener
  const selectAll = document.getElementById("select-all-pendentes");
  if (selectAll) {
    selectAll.onclick = () => {
      if (selectAll.checked) {
        filtrados.forEach(r => selecionadosPendentes.add(String(r.id)));
      } else {
        selecionadosPendentes.clear();
      }
      renderDashboard();
    };
  }

  // Individual Checkbox Listeners
  tbody.querySelectorAll(".chk-pendente").forEach(chk => {
    chk.addEventListener("change", (e) => {
      e.stopPropagation();
      const id = String(chk.dataset.id);
      if (chk.checked) {
        selecionadosPendentes.add(id);
      } else {
        selecionadosPendentes.delete(id);
      }
      renderDashboard();
    });
  });

  const btnBatch = document.getElementById("btn-batch-retirar");
  if (btnBatch) {
    btnBatch.onclick = () => {
      if (selecionadosPendentes.size > 0) {
        abrirModalRetirada(Array.from(selecionadosPendentes));
      }
    };
  }

  tbody.querySelectorAll(".btn-retirar").forEach(btn => {
    btn.addEventListener("click", () => abrirModalRetirada(String(btn.dataset.id)));
  });
  tbody.querySelectorAll(".thumb-btn").forEach(img => {
    img.addEventListener("click", () => abrirModalFoto(img.dataset.src));
  });
  carregarFotosLazy(tbody, "registros");
}

// Lista em cartões de "Envelopes Aguardando Retirada" — casca compacta only
// (ver .density-compact .pendentes-cards em style.css). Mesma lista já
// filtrada/ordenada que alimenta #tabela-pendentes, mesmo Set de seleção
// (selecionadosPendentes): tocar o cartão faz exatamente o que marcar o
// checkbox da linha faria. Sem permissão de retirada, o cartão vira só
// leitura — sem toque, sem seleção, mesma regra da tabela.
function renderPendentesCards(filtrados, podeRetirar) {
  const box = document.getElementById("pendentes-cards");
  if (!box) return;

  box.innerHTML = "";
  filtrados
    .sort((a, b) => new Date(b.dataOperacao) - new Date(a.dataOperacao))
    .forEach(r => {
      const dias = diffDias(r.dataOperacao);
      const risco = dias >= RISCO_DIAS;
      const isSelected = selecionadosPendentes.has(String(r.id));

      const card = document.createElement("button");
      card.type = "button";
      card.className = "pendentes-card" + (isSelected ? " selected" : "") + (podeRetirar ? "" : " bloqueado");
      card.innerHTML = `
        ${podeRetirar ? `<span class="pendentes-card-check"><svg class="ico-svg" aria-hidden="true"><use href="#ico-check"></use></svg></span>` : ""}
        <span class="pendentes-card-body">
          <span class="pendentes-card-loja">${opLabel(r.loja)}</span>
          <span class="pendentes-card-meta">${r.consultor} · ${formatDataHora(r.dataOperacao)}</span>
          <span class="pendentes-card-dias${risco ? " risco" : ""}">${dias}d aguardando</span>
        </span>
        <span class="pendentes-card-valor">${formatBRL(r.valorEnvelope)}</span>
        ${podeRetirar ? "" : `<span class="pendentes-card-lock">🔒 Só Bruno, Isabella ou Alexandra</span>`}
      `;
      if (podeRetirar) {
        card.addEventListener("click", () => {
          const id = String(r.id);
          if (selecionadosPendentes.has(id)) selecionadosPendentes.delete(id);
          else selecionadosPendentes.add(id);
          renderDashboard();
        });
      }
      box.appendChild(card);
    });
}

function fotoCelula(r) {
  if (r.fotoEnvelope && /^(data:image\/|https?:\/\/)/.test(r.fotoEnvelope)) {
    return `<img class="thumb-btn" src="${r.fotoEnvelope}" data-src="${r.fotoEnvelope}" alt="foto envelope">`;
  }
  const temFoto = r.temFoto || r.temfoto;
  if (temFoto) {
    const placeholderSvg = `data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='36' height='36' viewBox='0 0 36 36'><rect width='36' height='36' fill='%23f1f5f9' rx='6'/><text x='50%' y='50%' font-size='14' fill='%2364748b' text-anchor='middle' dy='.3em'>📷</text></svg>`;
    return `<img class="thumb-btn thumb-lazy" src="${placeholderSvg}" data-id="${escapeHtml(r.id)}" alt="foto envelope">`;
  }
  return `<span class="no-photo">sem foto</span>`;
}

// Busca em paralelo a foto de cada <img class="thumb-lazy"> ainda sem src
// dentro do tbody informado, e substitui o src quando chega. `rota` é
// "registros" (endpoint de foto correspondente).
const _fotosListaEmCarregamento = new Set();
function carregarFotosLazy(tbody, rota) {
  if (!tbody) return;
  tbody.querySelectorAll("img.thumb-lazy[data-id]").forEach(async (img) => {
    const id = img.dataset.id;
    const chave = `${rota}:${id}`;
    if (_fotosListaEmCarregamento.has(chave)) return;
    _fotosListaEmCarregamento.add(chave);
    try {
      const res = await fetch(`${API_BASE}/${rota}/${encodeURIComponent(id)}/foto`);
      if (res.ok) {
        const dados = await res.json();
        if (dados && dados.fotoEnvelope) {
          img.src = dados.fotoEnvelope;
          img.dataset.src = dados.fotoEnvelope;
          img.classList.remove("thumb-lazy");
          img.alt = "foto envelope";
          img.onclick = (e) => {
            e.stopPropagation();
            abrirModalFoto(dados.fotoEnvelope);
          };
          const listaObj = registros;
          const reg = (listaObj || []).find(x => String(x.id) === String(id));
          if (reg) reg.fotoEnvelope = dados.fotoEnvelope;
        }
      }
    } catch (e) {
      // foto é acessório: sem ela a linha ainda aparece normalmente
    } finally {
      _fotosListaEmCarregamento.delete(chave);
    }
  });
}

function avisoCelula(r) {
  if (r.tipoOperacao !== "Fechamento") return "—";
  return r.mensagemGerada
    ? `<span class="aviso-pill sim">✅ Mensagem gerada</span>`
    : `<span class="aviso-pill nao">⏳ Não gerada</span>`;
}

document.getElementById("filtro-loja-pendentes").addEventListener("change", renderDashboard);

// --- Modal retirada ---
const modalRetirada = document.getElementById("modal-retirada");
const autorizacaoWrap = document.getElementById("autorizacao-wrap");

function abrirModalRetirada(target) {
  if (!currentUser || !RETIRADA_PERMITIDA.includes(currentUser.nome)) {
    showModal("Apenas Bruno, Isabella ou Alexandra podem confirmar retiradas.", { icon: "🔒", title: "Acesso restrito" });
    return;
  }
  retiradaAlvoId = target; // Pode ser uma string ID ou um Array de IDs
  const isBatch = Array.isArray(target);

  if (isBatch) {
    const targetStrs = target.map(String);
    const selecionadosList = registros.filter(x => targetStrs.includes(String(x.id)));
    const totalVal = selecionadosList.reduce((s, r) => s + (Number(r.valorEnvelope) || 0), 0);
    document.getElementById("modal-sub-info").textContent =
      `[Retirada em Lote] ${target.length} envelopes selecionados — Total: ${formatBRL(totalVal)}`;
  } else {
    const r = registros.find(x => String(x.id) === String(target));
    if (r) {
      document.getElementById("modal-sub-info").textContent =
        `${r.loja} — ${r.consultor} — ${formatBRL(r.valorEnvelope)}`;
    }
  }

  setAgora(document.getElementById("retirada-data"));
  const isOwner = currentUser && (currentUser.role === "owner" || currentUser.nome === "Bruno" || currentUser.nome === "Isabella");
  const respInput = document.getElementById("retirada-responsavel");
  if (respInput) {
    respInput.value = isOwner ? currentUser.nome : "";
  }

  const respLabel = document.querySelector("label[for='retirada-responsavel']");
  if (respLabel) {
    respLabel.textContent = isOwner ? "Responsável pela Retirada (Opcional para Owner)" : "Responsável pela Retirada *";
  }

  const precisaAutorizacao = (typeof LIDERES_QUE_PRECISAM_AUTORIZACAO !== "undefined" ? LIDERES_QUE_PRECISAM_AUTORIZACAO : ["Alexandra"]).includes(currentUser ? currentUser.nome : "");
  autorizacaoWrap.classList.toggle("hidden", !precisaAutorizacao);
  document.getElementById("modal-confirmar").textContent = precisaAutorizacao ? "Enviar para Autorização" : "Confirmar Retirada";

  modalRetirada.classList.remove("hidden");
}

document.getElementById("modal-cancelar").addEventListener("click", () => {
  modalRetirada.classList.add("hidden");
  retiradaAlvoId = null;
});

document.getElementById("modal-confirmar").addEventListener("click", async () => {
  const data = document.getElementById("retirada-data").value;
  let responsavel = document.getElementById("retirada-responsavel").value.trim();

  const isOwner = currentUser && (currentUser.role === "owner" || currentUser.nome === "Bruno" || currentUser.nome === "Isabella");
  if (!responsavel && isOwner) {
    responsavel = currentUser.nome;
  }

  if (!data || !responsavel) {
    showModal("Preencha a data e o responsável pela retirada.", { icon: "📝", title: "Campos obrigatórios" });
    return;
  }

  const rawTarget = retiradaAlvoId;
  const targets = Array.isArray(rawTarget) ? rawTarget : (rawTarget ? [rawTarget] : []);
  if (targets.length === 0) return;

  const dataRetirada = new Date(data).toISOString();

  // Alexandra não confirma sozinha: a retirada vira uma solicitação
  // e Bruno/Isabella autorizam remotamente com o PRÓPRIO PIN.
  if (LIDERES_QUE_PRECISAM_AUTORIZACAO.includes(currentUser.nome)) {
    const listaOrigem = registros;
    const targetStrs = targets.map(String);
    const selecionados = listaOrigem.filter(r => targetStrs.includes(String(r.id)));
    const valorTotal = selecionados.reduce((s, r) => s + (Number(r.valorEnvelope) || 0), 0);
    const loja = selecionados[0] ? selecionados[0].loja : "";

    setLoading("modal-confirmar", true);
    try {
      const idSolicitacao = uid();
      await criarSolicitacaoRetiradaAPI({
        id: idSolicitacao,
        tipo: "cshow",
        registroIds: targets,
        loja,
        valorTotal,
        responsavel,
        dataRetirada,
        actorUsuario: currentUser.nome
      });
      acompanharSolicitacao(idSolicitacao);
      modalRetirada.classList.add("hidden");
      retiradaAlvoId = null;
      showToast("Solicitação enviada! Bruno ou Isabella vão autorizar no aparelho deles.", "sucesso");
    } catch (e) {
      showModal(e.message || "Erro ao enviar solicitação de retirada.", { icon: "⚠️", title: "Falha ao solicitar" });
    } finally {
      setLoading("modal-confirmar", false);
    }
    return;
  }

  const updates = {
    status: "retirado",
    dataRetirada: dataRetirada,
    retiradoPor: responsavel,
    confirmadoPorApp: currentUser ? currentUser.nome : "",
    autorizadoPor: null
  };

  setLoading("modal-confirmar", true);
  try {
    for (const rawId of targets) {
      const idStr = String(rawId);
      await atualizarRegistroAPI(rawId, updates);
      const r = registros.find(x => String(x.id) === idStr);
      if (r) {
        r.status = "retirado";
        r.dataRetirada = dataRetirada;
        r.retiradoPor = responsavel;
        r.confirmadoPorApp = currentUser ? currentUser.nome : "";
        r.autorizadoPor = null;
      }
      selecionadosPendentes.delete(idStr);
      selecionadosPendentes.delete(rawId);
    }

    modalRetirada.classList.add("hidden");
    retiradaAlvoId = null;

    renderDashboard();
    showToast(`${targets.length} retirada(s) confirmada(s) com sucesso!`, "sucesso");
  } catch (e) {
    showModal(e.message || "Erro ao confirmar retirada. Verifique a conexão e tente novamente.", { icon: "⚠️", title: "Falha ao confirmar" });
  } finally {
    setLoading("modal-confirmar", false);
  }
});

// --- Modal autorizar retirada (owner) ---
// Abre sozinho na tela de Bruno/Isabella quando Alexandra solicita uma
// retirada (evento em tempo real) ou quando o owner entra no app e existe
// alguma solicitação pendente. Fila simples: mostra uma de cada vez.
let filaAutorizacaoRetirada = [];
let solicitacaoRetiradaAtual = null;

const modalAutorizarRetirada = document.getElementById("modal-autorizar-retirada");
const autorizarRetiradaPinInput = document.getElementById("autorizar-retirada-pin");
const autorizarRetiradaErro = document.getElementById("autorizar-retirada-erro");

function souOwnerAutorizador() {
  return !!currentUser && currentUser.role === "owner";
}

function enfileirarSolicitacaoRetirada(solicitacao) {
  if (!souOwnerAutorizador() || !solicitacao || !solicitacao.id) return;
  if (solicitacao.tipo === "fa") return; // pedido antigo do módulo FaçaAmigos, removido
  const jaExiste = (solicitacaoRetiradaAtual && solicitacaoRetiradaAtual.id === solicitacao.id) ||
    filaAutorizacaoRetirada.some(s => s.id === solicitacao.id);
  if (jaExiste) return;
  filaAutorizacaoRetirada.push(solicitacao);
  mostrarProximaSolicitacaoRetirada();
}

function removerSolicitacaoDaFila(id, mensagemSeAberta) {
  filaAutorizacaoRetirada = filaAutorizacaoRetirada.filter(s => s.id !== id);
  if (solicitacaoRetiradaAtual && solicitacaoRetiradaAtual.id === id) {
    solicitacaoRetiradaAtual = null;
    modalAutorizarRetirada.classList.add("hidden");
    if (mensagemSeAberta) showToast(mensagemSeAberta, "info");
    mostrarProximaSolicitacaoRetirada();
  }
}

function mostrarProximaSolicitacaoRetirada() {
  if (solicitacaoRetiradaAtual || filaAutorizacaoRetirada.length === 0) return;
  solicitacaoRetiradaAtual = filaAutorizacaoRetirada.shift();
  const s = solicitacaoRetiradaAtual;

  const qtd = (s.registroIds || []).length;
  const qtdTexto = qtd > 1 ? `${qtd} envelopes` : "1 envelope";
  const dataFmt = s.dataRetirada ? new Date(s.dataRetirada).toLocaleString("pt-BR") : "-";
  document.getElementById("autorizar-retirada-info").textContent =
    `${s.solicitadoPor} pediu retirada de ${qtdTexto} — ${formatBRL(s.valorTotal || 0)} — Operação ${s.loja || "-"}. Responsável: ${s.responsavel || "-"}. Data proposta: ${dataFmt}.`;

  autorizarRetiradaPinInput.value = "";
  autorizarRetiradaErro.classList.add("hidden");
  autorizarRetiradaErro.textContent = "";
  modalAutorizarRetirada.classList.remove("hidden");
  autorizarRetiradaPinInput.focus();
}

document.getElementById("autorizar-retirada-confirmar").addEventListener("click", async () => {
  if (!solicitacaoRetiradaAtual) return;
  const pin = autorizarRetiradaPinInput.value.trim();
  if (!pin) {
    autorizarRetiradaErro.textContent = "Digite o seu PIN.";
    autorizarRetiradaErro.classList.remove("hidden");
    return;
  }

  const id = solicitacaoRetiradaAtual.id;
  setLoading("autorizar-retirada-confirmar", true);
  try {
    await autorizarSolicitacaoRetiradaAPI(id, pin);
    solicitacaoRetiradaAtual = null;
    modalAutorizarRetirada.classList.add("hidden");
    showToast("Retirada autorizada com sucesso!", "sucesso");
    mostrarProximaSolicitacaoRetirada();
    atualizarRegistrosNaTela();
  } catch (e) {
    if (e.status === 409) { // já respondida por outra pessoa
      removerSolicitacaoDaFila(id, e.message);
      atualizarRegistrosNaTela();
      return;
    }
    autorizarRetiradaErro.textContent = e.message || "PIN inválido.";
    autorizarRetiradaErro.classList.remove("hidden");
  } finally {
    setLoading("autorizar-retirada-confirmar", false);
  }
});

document.getElementById("autorizar-retirada-recusar").addEventListener("click", async () => {
  if (!solicitacaoRetiradaAtual) return;
  const confirmar = await showConfirm("Recusar esta solicitação de retirada? A Líder de Operações precisará revisar e enviar novamente.", { icon: "🚫", title: "Recusar retirada", confirmText: "Recusar", confirmClass: "btn-danger" });
  if (!confirmar) return;

  const id = solicitacaoRetiradaAtual.id;
  setLoading("autorizar-retirada-recusar", true);
  try {
    await recusarSolicitacaoRetiradaAPI(id, null);
    solicitacaoRetiradaAtual = null;
    modalAutorizarRetirada.classList.add("hidden");
    showToast("Solicitação de retirada recusada.", "info");
    mostrarProximaSolicitacaoRetirada();
    atualizarRegistrosNaTela();
  } catch (e) {
    if (e.status === 409) {
      removerSolicitacaoDaFila(id, e.message);
      atualizarRegistrosNaTela();
      return;
    }
    showModal(e.message || "Erro ao recusar retirada.", { icon: "⚠️", title: "Falha ao recusar" });
  } finally {
    setLoading("autorizar-retirada-recusar", false);
  }
});

async function carregarSolicitacoesRetiradaPendentes() {
  if (!souOwnerAutorizador()) return;
  const pendentes = await buscarSolicitacoesRetiradaPendentesAPI();
  pendentes.forEach(enfileirarSolicitacaoRetirada);
}

// --- Modal foto ---
const modalFoto = document.getElementById("modal-foto");
function abrirModalFoto(src) {
  if (!src || typeof src !== "string" || src.startsWith("data:image/svg+xml")) return;
  document.getElementById("modal-foto-img").src = src;
  modalFoto.classList.remove("hidden");
}
document.getElementById("modal-foto-fechar").addEventListener("click", () => {
  modalFoto.classList.add("hidden");
});

const RETIRADA_CUTOFFS = {
  'Icoaraci': '2025-06-05T23:59:59.999Z',
  'Marambaia': '2025-06-06T23:59:59.999Z',
  'Desligado': '2025-06-06T23:59:59.999Z',
  'Mário Covas': '2025-06-06T23:59:59.999Z',
  'Venda Direta': '2025-06-06T23:59:59.999Z'
};

function eHistoricoArquivado(r) {
  if (!r || !r.dataOperacao) return false;
  const cutoff = RETIRADA_CUTOFFS[r.loja] || '2025-06-06T23:59:59.999Z';
  return r.dataOperacao <= cutoff;
}

const HIST_PER_PAGE = 20;
let histPaginaAtual = 1;

function renderHistorico() {
  const filtroLoja = document.getElementById("filtro-loja-hist").value;
  const filtroStatus = document.getElementById("filtro-status-hist").value;
  const busca = document.getElementById("busca-hist").value.trim().toLowerCase();

  if (!historicoCompleto && (busca || (filtroStatus && filtroStatus !== "ativas" && filtroStatus !== "aguardando_retirada"))) {
    garantirHistoricoCompleto().then(ok => { if (ok) renderHistorico(); });
  }

  let lista = [...registros].sort((a, b) => new Date(b.dataOperacao) - new Date(a.dataOperacao));
  if (filtroLoja) lista = lista.filter(r => r.loja === filtroLoja);

  if (filtroStatus === "ativas") {
    lista = lista.filter(r => !eHistoricoArquivado(r));
  } else if (filtroStatus === "arquivados") {
    lista = lista.filter(r => eHistoricoArquivado(r));
  } else if (filtroStatus) {
    lista = lista.filter(r => r.status === filtroStatus);
  }

  if (busca) {
    lista = lista.filter(r =>
      [r.loja, r.consultor, r.observacoes].some(v => (v || "").toLowerCase().includes(busca))
    );
  }

  // KPIs (#9) (Ocultado a pedido do usuário)
  const kpiBar = document.getElementById("hist-kpi-bar");
  if (kpiBar) {
    kpiBar.remove();
  }

  // Paginação
  const totalPaginas = Math.max(1, Math.ceil(lista.length / HIST_PER_PAGE));
  if (histPaginaAtual > totalPaginas) histPaginaAtual = totalPaginas;
  const inicio = (histPaginaAtual - 1) * HIST_PER_PAGE;
  const paginada = lista.slice(inicio, inicio + HIST_PER_PAGE);

  const tbody = document.querySelector("#tabela-historico tbody");
  tbody.innerHTML = "";

  const statusLabel = {
    aberto: "Aberto",
    aguardando_retirada: "Aguardando retirada",
    retirado: "Retirado",
  };

  const isBruno = currentUser && currentUser.nome === "Bruno";

  paginada.forEach(r => {
    const tr = document.createElement("tr");
    let retiradaTexto = "—";
    if (r.dataRetirada) {
      retiradaTexto = `${formatDataHora(r.dataRetirada)} · ${escapeHtml(r.retiradoPor)}`;
      if (r.confirmadoPorApp) retiradaTexto += ` (confirmado por ${escapeHtml(r.confirmadoPorApp)}`;
      if (r.autorizadoPor) retiradaTexto += `, autorizado por ${escapeHtml(r.autorizadoPor)}`;
      if (r.confirmadoPorApp) retiradaTexto += `)`;
    }
    tr.innerHTML = `
      <td>${formatDataHora(r.dataOperacao)}</td>
      <td>${opChip(r.loja)}</td>
      <td>${escapeHtml(r.consultor)}</td>
      <td>${formatBRL(r.fundoCaixa)}</td>
      <td>${r.valorEnvelope != null ? formatBRL(r.valorEnvelope) : "—"}</td>
      <td>${r.valorFaturado != null ? formatBRL(r.valorFaturado) : "—"}</td>
      <td><span class="status-pill status-${r.status}">${statusLabel[r.status]}</span></td>
      <td>${retiradaTexto}</td>
      <td>${avisoCelula(r)}</td>
      <td>${fotoCelula(r)}</td>
      ${isBruno ? `<td><button class="btn-excluir" data-id="${escapeHtml(r.id)}">Excluir</button></td>` : ""}
    `;
    tbody.appendChild(tr);
  });

  document.getElementById("historico-vazio").classList.toggle("hidden", lista.length > 0);

  // Controles de paginação
  let paginacao = document.getElementById("hist-paginacao");
  if (!paginacao) {
    paginacao = document.createElement("div");
    paginacao.id = "hist-paginacao";
    paginacao.className = "paginacao";
    document.querySelector("#tabela-historico").closest(".table-wrap").appendChild(paginacao);
  }

  if (totalPaginas > 1) {
    paginacao.classList.remove("hidden");
    paginacao.innerHTML = `
      <button class="btn-pag" id="hist-prev" ${histPaginaAtual <= 1 ? "disabled" : ""}>← Anterior</button>
      <span class="pag-info">Página ${histPaginaAtual} de ${totalPaginas} (${lista.length} registros)</span>
      <button class="btn-pag" id="hist-next" ${histPaginaAtual >= totalPaginas ? "disabled" : ""}>Próxima →</button>
    `;
    document.getElementById("hist-prev").addEventListener("click", () => {
      if (histPaginaAtual > 1) { histPaginaAtual--; renderHistorico(); }
    });
    document.getElementById("hist-next").addEventListener("click", () => {
      if (histPaginaAtual < totalPaginas) { histPaginaAtual++; renderHistorico(); }
    });
  } else {
    paginacao.classList.add("hidden");
  }

  tbody.querySelectorAll(".thumb-btn").forEach(img => {
    img.addEventListener("click", () => abrirModalFoto(img.dataset.src));
  });
  carregarFotosLazy(tbody, "registros");

  tbody.querySelectorAll(".btn-excluir").forEach(btn => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const reg = registros.find(r => r.id === id);
      const info = reg ? `do colaborador "${reg.consultor}" no valor de R$ ${reg.valorEnvelope || reg.fundoCaixa || 0} da operação "${reg.loja}"` : "este registro";
      const confirmado = await showConfirm(
        `Deseja realmente apagar permanentemente o registro ${info}? Esta ação não pode ser desfeita.`,
        { icon: "🗑️", title: "Excluir registro", confirmText: "Excluir", cancelText: "Cancelar", confirmClass: "btn-danger" }
      );
      if (confirmado) {
        const sucesso = await excluirRegistroAPI(id);
        if (sucesso) {
          showToast("Registro apagado com sucesso!", "sucesso");
          renderDashboard();
          renderHistorico();
          renderMensal();
        } else {
          showModal("Erro ao apagar registro ou você não possui permissão.", { icon: "❌", title: "Erro" });
        }
      }
    });
  });
}

document.getElementById("filtro-loja-hist").addEventListener("change", () => { histPaginaAtual = 1; renderHistorico(); });
document.getElementById("filtro-status-hist").addEventListener("change", () => { histPaginaAtual = 1; renderHistorico(); });
let buscaHistDebounce;
document.getElementById("busca-hist").addEventListener("input", () => {
  clearTimeout(buscaHistDebounce);
  buscaHistDebounce = setTimeout(() => { histPaginaAtual = 1; renderHistorico(); }, 250);
});

// --- Dashboard Mensal ---
function mesKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function mesLabel(chave) {
  const [ano, mes] = chave.split("-");
  const nomes = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];
  return `${nomes[Number(mes) - 1]}/${ano}`;
}

const mensalMesInput = document.getElementById("mensal-mes-filtro");
(function initMesFiltro() {
  const now = new Date();
  mensalMesInput.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
})();
mensalMesInput.addEventListener("change", renderMensal);

function renderMensal() {
  const fechamentos = registros.filter(r => r.tipoOperacao === "Fechamento");
  const mesSelecionado = mensalMesInput.value;
  if (mesForaDaJanela(mesSelecionado)) {
    garantirHistoricoCompleto().then(ok => { if (ok) renderMensal(); });
  }

  const cardsWrap = document.getElementById("cards-lojas-mensal");
  cardsWrap.innerHTML = "";
  const totaisMes = {};

  LOJAS.forEach(loja => {
    const doMes = fechamentos.filter(r => r.loja === loja && mesKey(r.dataOperacao) === mesSelecionado);
    const total = doMes.reduce((s, r) => s + (Number(r.valorEnvelope) || 0), 0);
    totaisMes[loja] = total;

    const card = document.createElement("div");
    card.className = "loja-card";
    card.style.setProperty("--op-cor", opCor(loja));
    card.innerHTML = `
      <h4>${opLabel(loja)}</h4>
      <div class="valor">${formatBRL(total)}</div>
      <div class="meta"><span>${doMes.length} fechamento(s) no mês</span></div>
    `;
    cardsWrap.appendChild(card);
  });

  const barChart = document.getElementById("bar-chart-mensal");
  barChart.innerHTML = "";
  const maiorValor = Math.max(...Object.values(totaisMes), 1);
  LOJAS.forEach(loja => {
    const total = totaisMes[loja];
    const pct = Math.round((total / maiorValor) * 100);
    const row = document.createElement("div");
    row.className = "bar-row";
    row.innerHTML = `
      <span>${opLabel(loja)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <span class="bar-value">${formatBRL(total)}</span>
    `;
    barChart.appendChild(row);
  });

  const somaPorMesLoja = {};
  fechamentos.forEach(r => {
    const chave = `${mesKey(r.dataOperacao)}|${r.loja}`;
    if (!somaPorMesLoja[chave]) somaPorMesLoja[chave] = { mes: mesKey(r.dataOperacao), loja: r.loja, total: 0, qtd: 0 };
    somaPorMesLoja[chave].total += Number(r.valorEnvelope) || 0;
    somaPorMesLoja[chave].qtd += 1;
  });

  const linhas = Object.values(somaPorMesLoja).sort((a, b) => b.mes.localeCompare(a.mes) || a.loja.localeCompare(b.loja));
  const tbody = document.querySelector("#tabela-mensal tbody");
  tbody.innerHTML = "";
  linhas.forEach(l => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${mesLabel(l.mes)}</td>
      <td>${opChip(l.loja)}</td>
      <td>${formatBRL(l.total)}</td>
      <td>${l.qtd}</td>
    `;
    tbody.appendChild(tr);
  });

  document.getElementById("mensal-vazio").classList.toggle("hidden", linhas.length > 0);
}

// --- Exportar CSV ---
document.getElementById("btn-exportar").addEventListener("click", async () => {
  await garantirHistoricoCompleto(); // exporta o histórico inteiro, não só a janela inicial
  const header = ["Data", "Operação", "Consultor", "Movimento", "Fundo Caixa", "Valor Envelope", "Valor Faturado", "Status", "Data Retirada", "Retirado Por", "Confirmado Por", "Autorizado Por", "Mensagem Gerada", "Observacoes"];
  const linhas = registros.map(r => [
    formatDataHora(r.dataOperacao),
    r.loja,
    r.consultor,
    r.tipoOperacao,
    r.fundoCaixa,
    r.valorEnvelope ?? "",
    r.valorFaturado ?? "",
    r.status,
    r.dataRetirada ? formatDataHora(r.dataRetirada) : "",
    r.retiradoPor ?? "",
    r.confirmadoPorApp ?? "",
    r.autorizadoPor ?? "",
    r.tipoOperacao === "Fechamento" ? (r.mensagemGerada ? "Sim" : "Não") : "",
    (r.observacoes ?? "").replace(/[\r\n,]/g, " "),
  ]);
  const csv = [header, ...linhas].map(l => l.map(c => `"${c}"`).join(",")).join("\n");
  const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `controle_caixa_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

// --- Init & Verificação Periódica de Rede ---
atualizarCamposPorOperacao();
function mostrarEntradaImediata() {
  if (window.location.hash.startsWith("#sso=") ||
      (currentUser && PERFIS_ENTRADA_DIRETA.includes(currentUser.role))) {
    // Entra direto: mostra a moldura do app já, sem tela de espera.
    appEl.classList.add("app-carregando");
    appEl.classList.remove("hidden");
    return;
  }
  loginOverlay.classList.remove("hidden");
  if (currentUser && USERS.some(u => u.nome === currentUser.nome)) selecionarUsuarioLogin(currentUser.nome);
}
mostrarEntradaImediata();
inicializarDados();

// ==========================================================================
// SESSÃO: TIMEOUT POR INATIVIDADE (#17)
// ==========================================================================
let sessionTimer = null;
let sessionWarningTimer = null;
const SESSION_EVENTS = ["mousedown", "mousemove", "keydown", "touchstart", "scroll", "click"];

function resetSessionTimer() {
  if (!currentUser || sessionTimeoutMs === 0) {
    clearTimeout(sessionTimer);
    clearTimeout(sessionWarningTimer);
    return;
  }
  clearTimeout(sessionTimer);
  clearTimeout(sessionWarningTimer);

  // Warning timer (5 min antes ou logo antes de expirar)
  const warningTime = Math.max(1000, sessionTimeoutMs - 5 * 60 * 1000);
  sessionWarningTimer = setTimeout(() => {
    showToast("Sua sessão será bloqueada em breve por inatividade.", "info");
  }, warningTime);

  // Lock timer
  sessionTimer = setTimeout(() => {
    lockSession();
  }, sessionTimeoutMs);
}

function lockSession() {
  if (!currentUser) return;
  const overlay = document.getElementById("session-overlay");
  overlay.classList.remove("hidden");
  const sessionPin = document.getElementById("session-pin");
  sessionPin.value = "";
  updatePinDots(sessionPin, "pin-dots-session");
  document.getElementById("session-msg").classList.add("hidden");
  sessionPin.focus();
}

// Event listeners para reset do timer
SESSION_EVENTS.forEach(evt => {
  document.addEventListener(evt, () => {
    if (currentUser && document.getElementById("session-overlay").classList.contains("hidden")) {
      resetSessionTimer();
    }
  }, { passive: true });
});

// Desbloquear sessão (usa API segura quando online)
document.getElementById("session-unlock").addEventListener("click", async () => {
  const pinDigitado = document.getElementById("session-pin").value.trim();
  const msg = document.getElementById("session-msg");

  if (!currentUser) return;

  const eraPedidoDoServidor = sessaoRecusada;
  let pinCorreto = false;
  let aviso = "PIN incorreto. Tente novamente.";

  if (API_ONLINE) {
    try {
      const res = await fetch(`${API_BASE}/auth/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usuario: currentUser.nome, pin: pinDigitado })
      });
      const result = await res.json();
      pinCorreto = result.valid;
      if (result.valid) guardarTokenSessao(result.token);
      else if (result.inativo) aviso = "Acesso desativado. Fale com um owner.";
      else if (result.error) aviso = result.error;
      if (result.hasPin === false) {
        // PIN removido (ou criado só no aparelho): volta à tela de entrada para criar.
        const nome = currentUser.nome;
        delete pins[nome];
        localStorage.setItem(PIN_KEY, JSON.stringify(pins));
        document.getElementById("session-logout").click();
        selecionarUsuarioLogin(nome);
        return;
      }
    } catch (_e) {
      // Fallback local
      pinCorreto = pins[currentUser.nome] && (pins[currentUser.nome] === '****' || pinDigitado === pins[currentUser.nome]);
    }
  } else {
    pinCorreto = pins[currentUser.nome] && (pins[currentUser.nome] === '****' || pinDigitado === pins[currentUser.nome]);
  }

  if (pinCorreto) {
    fecharPedidoDePin();
    msg.classList.add("hidden");
    resetSessionTimer();
    showToast("Sessão desbloqueada!", "sucesso");
    if (eraPedidoDoServidor) retomarAposLogin();
  } else {
    msg.textContent = aviso;
    msg.classList.remove("hidden");
  }
});

// Logout da sessão bloqueada
document.getElementById("session-logout").addEventListener("click", () => {
  currentUser = null;
  localStorage.removeItem(USER_KEY);
  limparTokenSessao();
  resetLoginForm();
  fecharPedidoDePin();
  appEl.classList.add("hidden");
  loginOverlay.classList.remove("hidden");
});

// ==========================================================================
// RESUMO MATINAL (#6) — Apenas para Alexandra, Bruno e Isabella
// ==========================================================================
const RESUMO_KEY = "cacaushow_ultimo_resumo";
const RESUMO_USUARIOS = ["Alexandra", "Bruno", "Isabella"];

function mostrarResumoMatinal() {
  if (!currentUser || !RESUMO_USUARIOS.includes(currentUser.nome)) return;

  // Mostrar no máximo 1x por dia por usuário
  const hoje = new Date().toISOString().slice(0, 10);
  const ultimoResumo = carregarJSON(RESUMO_KEY, {});
  if (ultimoResumo[currentUser.nome] === hoje) return;

  const ontem = new Date();
  ontem.setDate(ontem.getDate() - 1);
  const hojeISO = new Date().toISOString();

  // Dados para o resumo
  const pendentes = registros.filter(r => r.status === "aguardando_retirada" && (Number(r.valorEnvelope) || 0) > 0);
  const totalPendente = pendentes.reduce((s, r) => s + (Number(r.valorEnvelope) || 0), 0);
  const pendentesMaisAntigos = pendentes.filter(r => diffDias(r.dataOperacao) >= RISCO_DIAS);

  const semFechamentoOntem = LOJAS.filter(loja =>
    !registros.some(r => r.loja === loja && r.tipoOperacao === "Fechamento" && mesmoDia(r.dataOperacao, ontem.toISOString()))
  );

  const envelopesPorLoja = {};
  LOJAS.forEach(loja => {
    const doLoja = pendentes.filter(r => r.loja === loja);
    envelopesPorLoja[loja] = {
      qtd: doLoja.length,
      total: doLoja.reduce((s, r) => s + (r.valorEnvelope || 0), 0)
    };
  });

  // Montar mensagem
  let msg = `📊 Bom dia, ${currentUser.nome}! Aqui está o resumo operacional:\n\n`;
  msg += `💰 Total em trânsito: ${formatBRL(totalPendente)}\n`;
  msg += `📦 Envelopes pendentes: ${pendentes.length}\n`;

  if (pendentesMaisAntigos.length > 0) {
    msg += `\n🔴 ${pendentesMaisAntigos.length} envelope(s) há ${RISCO_DIAS}+ dias sem retirada!\n`;
  }

  if (semFechamentoOntem.length > 0 && semFechamentoOntem.length < LOJAS.length) {
    msg += `\n⚠ Operações sem fechamento ontem: ${semFechamentoOntem.join(", ")}\n`;
  }

  msg += `\n📍 Detalhamento por operação:`;
  LOJAS.forEach(loja => {
    const info = envelopesPorLoja[loja];
    if (info.qtd > 0) {
      msg += `\n  • ${loja}: ${info.qtd} envelope(s) — ${formatBRL(info.total)}`;
    }
  });

  if (pendentes.length === 0) {
    msg += `\n\n✅ Todas as operações em dia! Nenhum envelope pendente.`;
  }

  showModal(msg, {
    icon: "☀️",
    title: "Resumo Matinal",
    btnText: "Entendido"
  });

  // Marcar como exibido hoje
  ultimoResumo[currentUser.nome] = hoje;
  localStorage.setItem(RESUMO_KEY, JSON.stringify(ultimoResumo));
}

// ==========================================================================
// FILA DE SINCRONIZAÇÃO OFFLINE (#16)
// ==========================================================================
const SYNC_QUEUE_KEY = "cacaushow_sync_queue";

function getSyncQueue() {
  return carregarJSON(SYNC_QUEUE_KEY, []);
}

function addToSyncQueue(action, { verificar = true } = {}) {
  const queue = getSyncQueue();
  queue.push({ ...action, qid: uid(), timestamp: new Date().toISOString() });
  localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(queue));
  atualizarBadgeSync();
  // Não há ping periódico: uma gravação que falhou é quem dispara a checagem.
  if (verificar && API_ONLINE) setTimeout(() => checkApiConnection(), 1500);
  agendarReenvio();
}

const idNaFila = item => item.qid || JSON.stringify(item);

function removerDaFila(item) {
  localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(getSyncQueue().filter(i => idNaFila(i) !== idNaFila(item))));
  atualizarBadgeSync();
}

function atualizarBadgeSync() {
  const queue = getSyncQueue();
  const badge = document.getElementById("sync-badge");
  const badgeCount = document.getElementById("sync-badge-count");
  if (badge) {
    if (queue.length > 0) {
      if (badgeCount) badgeCount.textContent = queue.length;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }
}

// O badge mostra só um número dentro de um ícone de nuvem; no celular não dá
// pra passar o mouse pra ler o title="Ações pendentes de sincronização", então
// o toque precisa explicar o que aquele número significa.
const syncBadgeEl = document.getElementById("sync-badge");
if (syncBadgeEl) {
  const explicarSyncBadge = (e) => {
    e.stopPropagation();
    const queue = getSyncQueue();
    if (queue.length === 0) return;
    showToast(`${queue.length} ${queue.length === 1 ? "ação" : "ações"} feita(s) offline aguardando conexão para sincronizar com o servidor.`, "info");
    if (API_ONLINE) {
      processarFilaSync();
    }
  };
  syncBadgeEl.addEventListener("click", explicarSyncBadge);
  syncBadgeEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      explicarSyncBadge(e);
    }
  });
}

var _filaEmCurso = null;
var _filaDeNovo = false;

// Um envio por vez: chamadas simultâneas não reenviam o mesmo item.
function processarFilaSync(opcoes = {}) {
  if (_filaEmCurso) { _filaDeNovo = true; return _filaEmCurso; }
  _filaEmCurso = enviarFilaSync(opcoes).finally(() => { _filaEmCurso = null; });
  return _filaEmCurso;
}

async function enviarFilaSync({ silencioso = false } = {}) {
  if (!API_ONLINE || !currentUser || sessaoRecusada) return;
  let queue = getSyncQueue();
  // Módulo FaçaAmigos removido: lançamentos que ficaram sem envio neste
  // aparelho são guardados à parte, para não se perderem nem travarem a fila.
  const antigosFa = queue.filter(i => String(i.type).startsWith("FA_"));
  if (antigosFa.length) {
    const guardados = carregarJSON("cacaushow_fa_nao_enviados", []);
    localStorage.setItem("cacaushow_fa_nao_enviados", JSON.stringify(guardados.concat(antigosFa)));
    queue = queue.filter(i => !antigosFa.includes(i));
    localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(queue));
    atualizarBadgeSync();
  }
  if (queue.length === 0) return;

  console.log(`Sincronizando ${queue.length} operação(ões) pendentes...`);
  const tentados = new Set();
  const lojasLidas = new Set(); // estoque já relido nesta passada
  let creditou = false;
  const deOutros = new Set(); // autores diferentes de quem está logado
  let enviados = 0;
  let falhas = 0;

  // Cada item enviado sai da fila na hora; o que entrar durante o envio (ou
  // falhar) continua guardado.
  do {
    _filaDeNovo = false;
    for (const item of getSyncQueue()) {
      if (sessaoRecusada || !currentUser) break; // o resto fica para depois do PIN
      if (tentados.has(idNaFila(item))) continue;
      tentados.add(idNaFila(item));
      try {
        let res;
        if (item.type === "CREATE") {
          res = await fetch(`${API_BASE}/registros?usuario=${encodeURIComponent(item.usuario || "")}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item.data)
          });
        } else if (item.type === "UPDATE") {
          res = await fetch(`${API_BASE}/registros/${item.id}?usuario=${encodeURIComponent(item.usuario || "")}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item.data)
          });
        } else if (item.type === "PIN") {
          res = await fetch(`${API_BASE}/pins`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item.data)
          });
        } else if (item.type === "INVENTARIO") {
          res = await fetch(
            `${API_BASE}/inventario/${encodeURIComponent(item.loja)}/${encodeURIComponent(item.data.code)}` +
            `?usuario=${encodeURIComponent(item.usuario || "")}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(item.data)
            }
          );
        } else if (item.type === "NF_ITEM") {
          res = await fetch(`${API_BASE}/nfs/${encodeURIComponent(item.nfNum)}/item/${encodeURIComponent(item.code)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item.data)
          });
        } else if (item.type === "NF_CONFERENCIA") {
          if (dbBridge.emTreinamento()) continue; // fica na fila para um usuário real
          const corpo = await prepararConferencia(item, lojasLidas);
          if (corpo === "substituida") continue;
          if (!corpo) { falhas++; continue; }
          creditou = true;
          res = await fetch(`${API_BASE}/nfs/${encodeURIComponent(item.nfKey.split("_")[0])}/conferencia`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(corpo)
          });
          if (res.status === 404) {
            // Reenviar não resolve; a contagem continua guardada no aparelho.
            removerDaFila(item);
            showToast(`A NF ${item.nfKey.split("_")[0]} não foi encontrada no servidor. A contagem ficou salva neste aparelho.`, "erro");
            continue;
          }
          if (res.ok) {
            const resposta = await res.json();
            if (resposta.success === false) res = null;
            else confirmarConferencia(item, resposta);
          }
        }

        if (!res || !res.ok) {
          falhas++;
        } else {
          removerDaFila(item);
          enviados++;
          const autor = item.usuario || (item.data && item.data.usuario);
          if (autor && currentUser && autor !== currentUser.nome) deOutros.add(autor);
        }
      } catch (_e) {
        falhas++;
      }
    }
  } while (_filaDeNovo);

  if (creditou) await dbBridge.enviarPendentes(); // um pacote de estoque por operação
  if (falhas > 0) agendarReenvio();
  avisarEnvioDeOutros(deOutros);
  if (silencioso || sessaoRecusada) return;
  if (falhas === 0 && enviados > 0) {
    showToast(`${enviados} registro(s) sincronizado(s) com sucesso!`, "sucesso");
  } else if (falhas > 0) {
    showToast(`${enviados} sincronizado(s), ${falhas} pendente(s).`, "info");
  }
}

// Quem entra num aparelho envia também o que outra pessoa deixou nele. O servidor
// registra o nome da sessão (quem enviou), então isso é avisado na tela.
function avisarEnvioDeOutros(nomes) {
  if (!nomes.size) return;
  showToast(`Enviado o que ${[...nomes].join(", ")} deixou neste aparelho. No servidor pode ficar registrado no seu nome.`, "info");
}

// Conferência aceita pelo servidor: a nota deixa de estar pendente, a menos que
// tenha sido editada depois do envio.
function confirmarConferencia(item, resposta) {
  carregarNfsLocais();
  const nf = importedNfs[item.nfKey];
  if (!nf || nf._rev !== item.rev) return;
  delete nf._pendente;
  delete nf._rev;
  if (resposta.info) {
    const { targetStore, rawEmissaoDate } = nf.info;
    delete nf.info.entradaOkEm;
    nf.info = { ...nf.info, ...resposta.info, targetStore, rawEmissaoDate };
  }
  if (resposta.concluidaEm) nf.info.concluidaEm = resposta.concluidaEm;
  salvarNfsLocais();
}

// Reconexão: não há ping periódico. Só enquanto estiver sem conexão (ou com
// envio pendente que falhou) um temporizador tenta de novo.
var _reenvioTimer = null;
var _reenvioEspera = 30000;
var _esteveOffline = false;

function haPendencias() {
  return getSyncQueue().length > 0 || dbBridge.temPendentes();
}

function agendarReenvio() {
  if (_reenvioTimer) return;
  _reenvioTimer = setTimeout(async () => {
    _reenvioTimer = null;
    if (!document.hidden) {
      if (!API_ONLINE) {
        await checkApiConnection();
      } else if (haPendencias()) {
        await processarFilaSync({ silencioso: true });
        await dbBridge.enviarPendentes();
        _reenvioEspera = Math.min(_reenvioEspera * 2, 300000);
      }
    }
    if (!API_ONLINE || haPendencias()) agendarReenvio();
    else _reenvioEspera = 30000;
  }, API_ONLINE ? _reenvioEspera : 30000);
}

const _originalCheckApi = checkApiConnection;
checkApiConnection = async function () {
  const wasOffline = !API_ONLINE;
  await _originalCheckApi();
  if (!API_ONLINE) {
    _esteveOffline = true;
    agendarReenvio();
    return false;
  }
  if (getSyncQueue().length > 0) processarFilaSync();
  if (wasOffline) {
    if (_esteveOffline && currentUser) {
      _esteveOffline = false;
      await dbBridge.migrarLocalParaServidor();
      atualizarDados(); // envia a contagem pendente e relê tudo
    } else {
      await iniciarSincronizacaoDoInventario(); // também envia a contagem pendente
    }
  }
  return true;
};

window.addEventListener("online", () => checkApiConnection());
window.addEventListener("offline", () => checkApiConnection());

// Badge de sync pendente
atualizarBadgeSync();

// Quando um Service Worker novo assume o controle, a tela aberta ainda está
// rodando o HTML/JS da versão anterior — recarrega uma vez para o deploy
// aparecer na hora. Só vale para troca de versão: numa primeira instalação
// não havia controller antes, e recarregar ali seria um refresh à toa.
if ("serviceWorker" in navigator) {
  const jaTinhaControlador = !!navigator.serviceWorker.controller;
  let recarregandoPorAtualizacao = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!jaTinhaControlador || recarregandoPorAtualizacao) return;
    recarregandoPorAtualizacao = true;
    window.location.reload();
  });
}

// ==================== PUSH NOTIFICATIONS ====================
// Perfis que registram inscrição push. A operadora de loja (consultora) entrou
// aqui por causa do lembrete de lançamento da Meta Hora a Hora: o aviso é dela,
// mas sem inscrição não havia para quem enviar. Quem recebe cada tipo continua
// sendo decidido no servidor (config/notifications.js) — estar inscrito não
// significa receber tudo.
const PERFIS_COM_PUSH = ['owner', 'consultora', 'consultora_dashboard'];

async function inscreverPushNotificacoes() {
  if (!PERFIS_COM_PUSH.includes(currentUser.role)) return;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;

  try {
    await navigator.serviceWorker.register('/sw.js');
    // register() resolve assim que o registro é aceito, mas o worker pode
    // ainda estar instalando — pushManager.subscribe() exige um worker ATIVO,
    // senão falha com "no active Service Worker". `.ready` só resolve quando
    // já há um worker ativo controlando esta página.
    const swReg = await navigator.serviceWorker.ready;
    console.log('Service Worker registrado', swReg);

    let subscription = await swReg.pushManager.getSubscription();
    if (!subscription) {
      // O Safari só entrega push quando o app está instalado na tela de
      // início. Chamar subscribe() fora disso falha em silêncio, e o usuário
      // fica achando que ativou. Reenviar uma inscrição que já existe segue
      // valendo (o bloco acima), porque não pede permissão nova.
      if ((window.Plataforma || {}).idioma === "ios" && !(window.Plataforma || {}).ehStandalone()) {
        console.info('Push no iOS exige o app instalado na tela de início.');
        return;
      }
      // Sem pedir permissão explicitamente, o subscribe() rejeita em alguns
      // navegadores e é bloqueado em outros por não vir de um gesto.
      if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') {
        const permissao = await Notification.requestPermission();
        if (permissao !== 'granted') return;
      }
      const resVapid = await fetch('/api/vapidPublicKey');
      const vapidPublicKey = await resVapid.text();

      const convertedVapidKey = urlBase64ToUint8Array(vapidPublicKey);
      subscription = await swReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: convertedVapidKey
      });
    }

    await fetch('/api/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription, usuario: currentUser.nome }),
      headers: { 'Content-Type': 'application/json' }
    });
    console.log('Inscrição push enviada para o servidor.');
  } catch (error) {
    console.error('Erro ao inscrever push notification', error);
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

// ==================== PWA INSTALL PROMPT ====================
// `beforeinstallprompt` é do Chromium: o Safari nunca dispara. Sem um caminho
// próprio, o botão de instalar ficava escondido para sempre no iPhone e no
// iPad — justamente onde instalar na tela de início é o que habilita as
// notificações push do iOS. O idioma detectado no <head> dá o ramo.
const _plat = window.Plataforma || { idioma: "desktop", ehStandalone: () => false };

let deferredInstallPrompt = null;
const btnInstalarPwa = document.getElementById("btn-instalar-pwa");

if (btnInstalarPwa && _plat.idioma === "ios" && !_plat.ehStandalone()) {
  btnInstalarPwa.classList.remove("hidden");
  btnInstalarPwa.addEventListener("click", () => {
    showModal(
      "Toque em Compartilhar na barra do Safari e escolha \"Adicionar à Tela de Início\". " +
      "Instalado, o app abre em tela cheia e passa a poder enviar notificações.",
      { icon: "📲", title: "Instalar no iPhone ou iPad" }
    );
  });
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (btnInstalarPwa) {
    btnInstalarPwa.classList.remove("hidden");
  }
});

if (btnInstalarPwa) {
  btnInstalarPwa.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    console.log(`Resultado do prompt de instalação: ${outcome}`);
    deferredInstallPrompt = null;
    btnInstalarPwa.classList.add("hidden");
  });
}

window.addEventListener("appinstalled", () => {
  console.log("Aplicativo HuB Operações instalado com sucesso.");
  if (btnInstalarPwa) {
    btnInstalarPwa.classList.add("hidden");
  }
  showToast("Aplicativo HuB Operações instalado com sucesso!", "success");
});

/* ==========================================================================
   CACAU SHOW UNIFIED DATABASE BRIDGE - INTEGRAÇÃO APP CONTROLE DE CAIXA & INVENTÁRIO
   ========================================================================== */
const INV_PENDENTES_KEY = "cacaushow_inv_pendentes";
const INV_ESPERA_MS = 30000;

class CacauShowControlBoxBridge {
  constructor() {
    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('cacaushow_app_bridge') : null;
    // Um timer só: o que foi contado sai num pacote depois de 30s sem digitar.
    this.timerEnvio = null;
    this.envioEmCurso = null;
    this.initListeners();
  }

  initListeners() {
    if (this.channel) {
      this.channel.onmessage = (event) => {
        if (event.data && event.data.type === 'INVENTORY_UPDATE') {
          const { storeId, payload } = event.data;
          console.log(`📦 [Inventário & Validade -> Caixa] Atualização recebida para a Operação ${storeId}:`, payload);
          if (typeof showToast === 'function') {
            showToast(`📦 Estoque Atualizado: ${payload.description} (${payload.countedQty || 0} UN)`, "info");
          }
        }
      };
    }
  }

  // Obter inventário e validades da loja
  getInventarioLoja(storeId) {
    const items = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key.startsWith(`cacaushow_db_inventory_${storeId}_`)) {
        try {
          items.push(JSON.parse(localStorage.getItem(key)));
        } catch (e) { }
      }
    }
    return items;
  }

  // Dar baixa de venda no estoque do inventário direto do Caixa
  baixarEstoqueVenda(storeId, productCode, qtdVendida) {
    const key = `cacaushow_db_inventory_${storeId}_${productCode}`;
    const data = localStorage.getItem(key);
    if (data) {
      const item = JSON.parse(data);
      const atual = Number(item.countedQty || 0);
      item.countedQty = Math.max(0, atual - qtdVendida);
      item.lastUpdated = new Date().toISOString();

      localStorage.setItem(key, JSON.stringify(item));
      this.agendarEnvio(storeId, item);
      if (this.channel) {
        this.channel.postMessage({ type: 'INVENTORY_UPDATE', storeId, payload: item });
      }
      return item;
    }
    return null;
  }

  // Monta o payload padrão e grava no localStorage (cache local / modo offline)
  gravarLocal(storeId, item) {
    if (!storeId || !item || !item.code) return null;
    const key = `cacaushow_db_inventory_${storeId}_${item.code}`;
    const payload = {
      code: item.code,
      barras: item.barras || '',
      description: item.description || '',
      validade: item.validade ? new Date(item.validade).toISOString() : null,
      daysRemaining: item.daysRemaining,
      countedQty: item.countedQty !== undefined ? item.countedQty : '',
      dataEntrada: item.dataEntrada || '',
      qtdEntradaUnidades: item.qtdEntradaUnidades || 0,
      qtdEntradaCaixas: item.qtdEntradaCaixas || 0,
      atualizadoPor: item.atualizadoPor || (typeof currentUser === 'object' && currentUser ? currentUser.nome : null),
      lastUpdated: item.lastUpdated || new Date().toISOString()
    };
    localStorage.setItem(key, JSON.stringify(payload));
    agendarAtualizacaoAvisos();
    return payload;
  }

  // Salvar item de inventário: grava local, manda para o servidor (com debounce)
  // e avisa as outras abas deste mesmo navegador.
  saveInventoryItem(storeId, item) {
    const payload = this.gravarLocal(storeId, item);
    if (!payload) return;

    this.agendarEnvio(storeId, payload);
    if (this.channel) {
      this.channel.postMessage({ type: 'INVENTORY_UPDATE', storeId, payload });
    }
    return payload;
  }

  // ---- Itens alterados e ainda não enviados (persistido: sobrevive a recarga) ----
  lerPendentes() {
    return carregarJSON(INV_PENDENTES_KEY, {});
  }

  gravarPendentes(pendentes) {
    localStorage.setItem(INV_PENDENTES_KEY, JSON.stringify(pendentes));
  }

  temPendentes() {
    return Object.values(this.lerPendentes()).some(itens => Object.keys(itens).length > 0);
  }

  descartarPendente(storeId, code) {
    const pendentes = this.lerPendentes();
    if (pendentes[storeId]) delete pendentes[storeId][code];
    this.gravarPendentes(pendentes);
  }

  // Códigos que a leitura do servidor não pode sobrescrever.
  codigosNaoEnviados(storeId) {
    const codigos = new Set(Object.keys(this.lerPendentes()[storeId] || {}));
    getSyncQueue().forEach(i => {
      if (i.type === 'INVENTARIO' && String(i.loja) === String(storeId) && i.data) codigos.add(String(i.data.code));
    });
    return codigos;
  }

  emTreinamento() {
    return !!(typeof currentUser === 'object' && currentUser && currentUser.nome && currentUser.nome.includes('Treinamento'));
  }

  agendarEnvio(storeId, payload) {
    if (this.emTreinamento()) return; // Modo treinamento nunca escreve no banco
    const pendentes = this.lerPendentes();
    pendentes[storeId] = pendentes[storeId] || {};
    pendentes[storeId][payload.code] = {
      versao: uid(),
      usuario: (currentUser && currentUser.nome) || ''
    };
    this.gravarPendentes(pendentes);
    clearTimeout(this.timerEnvio);
    this.timerEnvio = setTimeout(() => this.enviarPendentes(), INV_ESPERA_MS);
  }

  // Envia o que está pendente: um POST /inventario/bulk por operação.
  enviarPendentes({ keepalive = false } = {}) {
    if (this.envioEmCurso) return this.envioEmCurso.then(() => this.enviarPendentes({ keepalive }));
    if (!this.temPendentes() || this.emTreinamento()) return Promise.resolve(true);
    if (!currentUser || sessaoRecusada) return Promise.resolve(false); // espera o login
    if (!API_ONLINE) { agendarReenvio(); return Promise.resolve(false); }
    clearTimeout(this.timerEnvio);
    this.envioEmCurso = this.enviarLotes(keepalive).finally(() => { this.envioEmCurso = null; });
    return this.envioEmCurso;
  }

  async enviarLotes(keepalive) {
    const usuario = (currentUser && currentUser.nome) || '';
    const inicial = this.lerPendentes();
    const deOutros = new Set();
    let tudoOk = true;

    for (const loja of Object.keys(inicial)) {
      const entradas = Object.entries(inicial[loja]);
      for (let i = 0; i < entradas.length; i += 100) {
        if (sessaoRecusada) return false;
        const lote = entradas.slice(i, i + 100);
        const itens = [];
        lote.forEach(([code, meta]) => {
          const item = carregarJSON(`cacaushow_db_inventory_${loja}_${code}`, null);
          if (item) itens.push({ ...item, atualizadoPor: meta.usuario || item.atualizadoPor });
          else this.descartarPendente(loja, code);
        });
        if (!itens.length) continue;

        try {
          const body = JSON.stringify({ loja, itens, usuario });
          const res = await fetch(`${API_BASE}/inventario/bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            // o navegador só aceita keepalive até 64 KB
            keepalive: keepalive && new Blob([body]).size < 60000
          });
          const data = await res.json();
          // O bulk responde 200 com erros > 0 quando grava só parte.
          if (!res.ok || data.erros > 0) throw new Error(`Falha no envio (HTTP ${res.status})`);
          // Só sai da lista quem não foi alterado de novo durante o envio.
          const atual = this.lerPendentes();
          lote.forEach(([code, meta]) => {
            if (atual[loja] && atual[loja][code] && atual[loja][code].versao === meta.versao) delete atual[loja][code];
          });
          this.gravarPendentes(atual);
          lote.forEach(([, meta]) => { if (meta.usuario && meta.usuario !== usuario) deOutros.add(meta.usuario); });
        } catch (e) {
          console.error('[Inventário] Falha ao enviar contagem, fica pendente:', e);
          tudoOk = false;
        }
      }
    }

    avisarEnvioDeOutros(deOutros);
    if (!tudoOk) agendarReenvio();
    return tudoOk;
  }

  // Traz o inventário da loja do servidor e atualiza o cache local.
  async carregarDoServidor(storeId, { timeoutMs = 15000 } = {}) {
    if (!API_ONLINE || !currentUser) return null;
    try {
      const antes = this.codigosNaoEnviados(storeId);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      let itens;
      try {
        const res = await fetch(`${API_BASE}/inventario?loja=${encodeURIComponent(storeId)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        itens = await res.json();
      } finally {
        clearTimeout(timeoutId);
      }
      if (!Array.isArray(itens)) return null;

      const protegidos = new Set([...antes, ...this.codigosNaoEnviados(storeId)]);
      itens.forEach(item => {
        if (!protegidos.has(String(item.code))) this.gravarLocal(storeId, item);
      });

      // Baixa dada em outro aparelho: some daqui o que o servidor tinha e não tem mais.
      const chaveVistos = `cacaushow_inv_srv_${storeId}`;
      const agora = new Set(itens.map(item => String(item.code)));
      carregarJSON(chaveVistos, []).forEach(code => {
        if (!agora.has(code) && !protegidos.has(code)) localStorage.removeItem(`cacaushow_db_inventory_${storeId}_${code}`);
      });
      localStorage.setItem(chaveVistos, JSON.stringify([...agora]));
      agendarAtualizacaoAvisos();
      return itens;
    } catch (e) {
      console.error('[Inventário] Não foi possível carregar do servidor:', e);
      return null;
    }
  }

  /**
   * Sobe para o servidor o inventário que já estava salvo neste aparelho.
   * Roda uma única vez por navegador — sem isso, as contagens em andamento
   * quando esta versão entrou no ar ficariam presas no celular de quem contou.
   */
  async migrarLocalParaServidor() {
    const FLAG = 'cacaushow_inv_migrado_v1';
    if (localStorage.getItem(FLAG) === '1' || !API_ONLINE || this.emTreinamento()) return;
    if (!currentUser || sessaoRecusada) return;

    const porLoja = {};
    const prefixo = 'cacaushow_db_inventory_';
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefixo)) continue;
      const resto = key.slice(prefixo.length);
      const sep = resto.indexOf('_');
      if (sep <= 0) continue;
      const loja = resto.slice(0, sep);
      try {
        const item = JSON.parse(localStorage.getItem(key));
        if (!item || !item.code) continue;
        (porLoja[loja] = porLoja[loja] || []).push(item);
      } catch (e) { }
    }

    const lojas = Object.keys(porLoja);
    if (lojas.length === 0) {
      localStorage.setItem(FLAG, '1');
      return;
    }

    const usuario = (typeof currentUser === 'object' && currentUser && currentUser.nome) ? currentUser.nome : '';
    let tudoOk = true;
    for (const loja of lojas) {
      try {
        const res = await fetch(`${API_BASE}/inventario/bulk`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            loja,
            itens: porLoja[loja],
            usuario,
            origem: 'migracao'
          })
        });
        if (!res.ok) tudoOk = false;
      } catch (e) {
        tudoOk = false;
      }
    }

    if (tudoOk) {
      localStorage.setItem(FLAG, '1');
      console.log(`[Inventário] Migração concluída: ${lojas.length} operação(s) enviadas ao servidor.`);
    }
  }
}

window.cacauShowBoxBridge = new CacauShowControlBoxBridge();
const dbBridge = window.cacauShowBoxBridge;

/* ==========================================================================
   CACAU SHOW LOGISTICS & INVENTORY SYSTEM - INTEGRATED ENGINE
   ========================================================================== */

let products = [];
let currentFilter = 'all';
let searchQuery = '';
let html5QrCode = null;
let importedNfs = {};
let activeNfNumber = null;
let activeNfNumbers = [];
let selectedNfNumbers = [];
let nfSearchQuery = '';
let nfStatusFilter = 'all';
let html5QrCodeNf = null;
let currentStore = '9175';
let nfGalleryStoreFilter = null; // aba ativa da galeria de NF-e (separação física por loja)
const today = new Date();
const formattedTodayStr = today.toLocaleDateString('pt-BR');

// ==========================================================================
// CODBARRA_CONSULTA — Biblioteca de Consulta de Códigos de Barras
// Regra de prioridade na leitura:
//   1º) CodBarra (EAN/barras do produto) — campo "barras" no XML da NF-e
//   2º) CodProduto (código da etiqueta da caixa) — fallback via CSV
// Os dois mapas abaixo permitem converter em ambas as direções:
//   codBarraParaCodProd["7896986207013"] → "1000001"
//   codProdParaCodBarra["1000001"]       → "7896986207013"
// ==========================================================================
let codBarraParaCodProd = {}; // CodBarra (EAN) → CodProd
let codProdParaCodBarra = {}; // CodProd → CodBarra (EAN)
let codBarraParaDesc    = {}; // CodBarra → Descrição do produto
let codProdParaDesc     = {}; // CodProd  → Descrição do produto

// Parser CSV que respeita campos entre aspas (ex: "BOMBOM 13,5G" tem vírgula interna)
function parseCSVLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

async function carregarCodBarraConsulta() {
  try {
    const url = window.location.protocol === 'file:'
      ? 'http://localhost:5000/api/codbarra-consulta'
      : '/api/codbarra-consulta';
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const csvText = await res.text();
    const linhas = csvText.split(/\r?\n/);
    // Header: CodProd,Desc. Prod.,CodBarra
    // O CodBarra é sempre a última coluna; a descrição pode conter vírgulas (campos entre aspas)
    for (let i = 1; i < linhas.length; i++) {
      const linha = linhas[i].trim();
      if (!linha) continue;
      const partes = parseCSVLine(linha);
      if (partes.length < 2) continue;
      const codProd  = partes[0].trim();
      const codBarra = partes[partes.length - 1].trim();
      const desc     = partes.slice(1, partes.length - 1).join(',').trim();
      if (codProd) {
        codProdParaDesc[codProd] = desc;
        if (codBarra) {
          codBarraParaCodProd[codBarra]  = codProd;
          codProdParaCodBarra[codProd]   = codBarra;
          codBarraParaDesc[codBarra]     = desc;
        }
      }
    }
    console.log(`[CodBarra] Biblioteca carregada: ${Object.keys(codBarraParaCodProd).length} registros com EAN, ${Object.keys(codProdParaDesc).length} produtos no total.`);
    // Enriquece produtos sem EAN no inventário e nas NF-es importadas
    enrichirProdutosComBarras();
  } catch (err) {
    console.warn('[CodBarra] Falha ao carregar Codbarra_Consulta.csv:', err.message);
  }
}

// Popula o campo barras (EAN) em produtos de NF-e e itens de inventário que chegaram sem EAN.
// Usa o CSV como ponte: CodProd → CodBarra. Isso garante que a leitura pelo scanner
// seja sempre resolvida na 1ª tentativa (CodBarra direto), evitando depender do fallback.
function enrichirProdutosComBarras() {
  // Enriquece NF-es importadas
  let nfsAlteradas = false;
  for (const key of Object.keys(importedNfs)) {
    const nf = importedNfs[key];
    if (!Array.isArray(nf.products)) continue;
    for (const p of nf.products) {
      if (!p.barras && p.code) {
        const ean = codProdParaCodBarra[p.code.toString()];
        if (ean) { p.barras = ean; nfsAlteradas = true; }
      }
    }
  }
  if (nfsAlteradas) {
    try { localStorage.setItem('cacaushow_imported_nfs', JSON.stringify(importedNfs)); } catch (e) {}
  }

  // Enriquece itens de inventário em localStorage
  const lojas = ['9175', '4304'];
  for (const lojaId of lojas) {
    const items = dbBridge.getInventarioLoja(lojaId);
    for (const item of items) {
      if (!item.barras && item.code) {
        const ean = codProdParaCodBarra[item.code.toString()];
        if (ean) { item.barras = ean; dbBridge.saveInventoryItem(lojaId, item); }
      }
    }
  }

  // Atualiza o array products em memória (inventário aberto)
  if (Array.isArray(products)) {
    for (const p of products) {
      if (!p.barras && p.code) {
        const ean = codProdParaCodBarra[p.code.toString()];
        if (ean) p.barras = ean;
      }
    }
  }
}

/**
 * Resolve um código lido pela câmera para um produto da NF-e ou do inventário.
 * Prioridade:
 *   1) Busca direta pelo CodBarra (campo "barras") — leitura do código EAN do produto.
 *   2) Fallback: se o código lido for um CodBarra no CSV, converte para CodProd e busca pelo code.
 *   3) Fallback: se o código lido for diretamente um CodProduto (etiqueta da caixa), busca pelo code.
 *
 * @param {Array} produtosList - Array de produtos para buscar
 * @param {string} cleanCode   - Código limpo lido pela câmera
 * @returns {{ produto: object|null, metodo: string }}
 */
function resolverCodigoBipado(produtosList, cleanCode) {
  if (!Array.isArray(produtosList) || !cleanCode) return { produto: null, metodo: 'não encontrado' };
  const codeStr = String(cleanCode).trim();
  if (!codeStr) return { produto: null, metodo: 'não encontrado' };

  // 1º — CodBarra direto (EAN lido da câmera)
  let p = produtosList.find(prod => prod && prod.barras && String(prod.barras).trim() === codeStr);
  if (p) return { produto: p, metodo: 'CodBarra' };

  // 2º — Fallback via CSV: CodBarra → CodProd
  const codProdViaBarras = codBarraParaCodProd[codeStr];
  if (codProdViaBarras) {
    p = produtosList.find(prod => prod && prod.code && String(prod.code).trim() === String(codProdViaBarras).trim());
    if (p) return { produto: p, metodo: 'CodBarra→CodProd (CSV)' };
  }

  // 3º — Fallback: o operador leu o CodProduto da etiqueta da caixa
  p = produtosList.find(prod => prod && prod.code && String(prod.code).trim() === codeStr);
  if (p) {
    // Se o produto ainda não tem EAN, enriquece a partir do CSV
    if (!p.barras && codProdParaCodBarra[codeStr]) {
      p.barras = codProdParaCodBarra[codeStr];
    }
    return { produto: p, metodo: 'CodProduto' };
  }

  return { produto: null, metodo: 'não encontrado' };
}

// Produto repetido na nota: o bipe vai para a primeira linha que ainda falta.
function resolverLinhaBipada(produtos, cleanCode) {
  const { produto, metodo } = resolverCodigoBipado(produtos, cleanCode);
  if (!produto) return { produto: null, metodo };
  const pendente = produtos.find(x => x && String(x.code) === String(produto.code) &&
    (Number(x.countedQty) || 0) < (x.nfQty || 0));
  return { produto: pendente || produto, metodo };
}

function inicializarImportedNfs() {
  // Carrega dados locais como ponto de partida
  const salvas = carregarJSON("cacaushow_imported_nfs", {});
  const limpas = {};
  
  for (const numNF in salvas) {
    const nf = salvas[numNF];
    if (!nf || !nf.info) continue;
    
    if (!nf.info.targetStore) {
      nf.info.targetStore = '9175';
    }
    if (nf.products) {
      nf.products.forEach(p => {
        if (p.validade && !(p.validade instanceof Date)) p.validade = new Date(p.validade);
      });
    }
    if (nf.info && nf.info.rawEmissaoDate && !(nf.info.rawEmissaoDate instanceof Date)) {
      nf.info.rawEmissaoDate = new Date(nf.info.rawEmissaoDate);
    }
    limpas[numNF] = nf;
  }
  
  // NÃO sobrescreve se o servidor já carregou dados mais recentes
  if (!window._nfsServerLoaded) {
    importedNfs = limpas;
  } else {
    // Merge: server data tem prioridade, mas mantém locais não presentes no servidor
    importedNfs = Object.assign({}, limpas, importedNfs);
  }
  
  const keys = Object.keys(importedNfs);
  if (keys.length > 0 && !activeNfNumber) {
    activeNfNumber = keys[0];
  }
  
  nfGalleryStoreFilter = 'todas';
}

// Init Event Listeners para a Logística
// ==========================================================================
// MÓDULO: PREFERÊNCIAS DE NOTIFICAÇÕES (Owner pode configurar)
// ==========================================================================

function loadNotificationPrefs() {
  const saved = localStorage.getItem(NOTIF_PREFS_KEY);
  return saved ? JSON.parse(saved) : JSON.parse(JSON.stringify(DEFAULT_NOTIF_PREFS));
}

async function saveNotificationPrefs(prefs, masterEnabled) {
  localStorage.setItem(NOTIF_PREFS_KEY, JSON.stringify(prefs));
  await salvarConfigAPI("notificacoes_config", JSON.stringify(prefs));

  localStorage.setItem(NOTIF_MASTER_KEY, masterEnabled ? "1" : "0");
  await salvarConfigAPI("notificacoes_eventos_ativas", masterEnabled ? "1" : "0");

  renderNotificationTable();
  showToast(
    masterEnabled
      ? "Preferências salvas. Notificações de eventos ativadas."
      : "Preferências salvas. Notificações de eventos desativadas (nenhum alerta será enviado).",
    "sucesso"
  );
}

function shouldNotifyUser(notificationType, userRole) {
  const prefs = loadNotificationPrefs();
  const notifKey = notificationType;
  const roleKey = ROLE_NOTIF_MAP[userRole] || "colab";

  if (prefs[notifKey] && prefs[notifKey][roleKey] !== undefined) {
    return prefs[notifKey][roleKey];
  }
  return true; // default: notificar
}

function getNotificationChannel(notificationType, userRole) {
  const prefs = loadNotificationPrefs();
  const notifKey = notificationType;
  const roleKey = ROLE_NOTIF_MAP[userRole] || "colab";
  const channelKey = `${roleKey}_ch`;

  if (prefs[notifKey] && prefs[notifKey][channelKey]) {
    return prefs[notifKey][channelKey];
  }
  return "email"; // default: email
}

function sendNotification(destinatarios, assunto, mensagem, canal = "email") {
  if (!destinatarios || destinatarios.length === 0) return;

  const textCheck = `${assunto || ''} ${mensagem || ''}`.toLowerCase();
  const isDivergencia = textCheck.includes('divergênc') || textCheck.includes('divergenc');

  if (canal === "push" && !isDivergencia) {
    // Enviar Push Notification
    if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
      const triggerPush = (registration) => {
        if (registration && registration.showNotification) {
          registration.showNotification(assunto, {
            body: mensagem,
            icon: "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            tag: "notificacao-cacau",
            requireInteraction: true
          }).catch(err => console.warn("[Notification] Erro ao exibir:", err));
        }
      };

      if (Notification.permission === "granted") {
        navigator.serviceWorker.getRegistration().then(triggerPush).catch(err => console.warn("[Notification] Erro ao obter SW:", err));
      } else if (Notification.permission === "default") {
        Notification.requestPermission().then(permission => {
          if (permission === "granted") {
            navigator.serviceWorker.getRegistration().then(triggerPush).catch(err => console.warn("[Notification] Erro ao obter SW:", err));
          }
        }).catch(err => console.warn("[Notification] Permissão recusada:", err));
      }
    }
  }

  // Sempre enviar para backend (email ou push via servidor)
  fetch('/api/notificar-gestao', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      destinatarios: destinatarios,
      assunto: assunto,
      mensagem: mensagem,
      canal: isDivergencia && canal === "push" ? "email" : canal
    })
  }).catch(err => console.error('Erro ao enviar notificação:', err));
}

function initializeNotificationPrefs() {
  const prefs = loadNotificationPrefs();

  // Preencher checkboxes baseado nas preferências salvas
  Object.keys(prefs).forEach(notifType => {
    const colab = document.getElementById(`notif-${notifType}-colab`);
    const lider = document.getElementById(`notif-${notifType}-lider`);
    const owner = document.getElementById(`notif-${notifType}-owner`);

    if (colab) colab.checked = prefs[notifType].colab;
    if (lider) lider.checked = prefs[notifType].lider;
    if (owner) owner.checked = prefs[notifType].owner;
  });
}

// O lembrete de lançamento da Meta Hora a Hora é aviso de execução: só a
// operadora da loja recebe. O servidor já força essa regra
// (config/notifications.js) — aqui a célula fica travada para a tela não
// prometer um envio que nunca vai acontecer.
function tipoExclusivoDaOperadora(notifType, role) {
  return notifType === "meta-lembrete" && role !== "colab";
}

function renderNotifRoleCell(notifType, role, isOwner) {
  const isPushDisabledForType = notifType === "divergencia";
  const soOperadora = tipoExclusivoDaOperadora(notifType, role);
  const dis = (!isOwner || soOperadora) ? "disabled" : "";
  const fade = (!isOwner || soOperadora) ? "opacity: 0.5;" : "";
  const disPush = (!isOwner || isPushDisabledForType || soOperadora) ? "disabled" : "";
  const fadePush = (!isOwner || isPushDisabledForType || soOperadora) ? "opacity: 0.4;" : "";
  const tituloCelula = soOperadora ? ' title="Exclusivo da consultora da operação — Líder e Owner acompanham pelo resumo de atraso"' : "";

  return `
    <div class="flex flex-col gap-1.5"${tituloCelula}>
      <label class="flex items-center gap-2">
        <input type="checkbox" id="notif-${notifType}-${role}" class="notif-check" data-type="${notifType}" data-role="${role}" ${dis} style="${fade}" />
        <span style="font-size: 0.75rem; opacity: 0.75;">${soOperadora ? "Só a operadora" : "Ativo"}</span>
      </label>
      <div class="flex items-center gap-3 pl-1">
        <label class="flex items-center gap-1">
          <input type="radio" name="notif-${notifType}-${role}-channel" value="email" class="notif-channel" data-type="${notifType}" data-role="${role}" ${dis} style="${fade}" />
          <span style="font-size: 0.75rem;">Email</span>
        </label>
        <label class="flex items-center gap-1" title="${isPushDisabledForType ? 'Push desativado temporariamente para divergências' : ''}">
          <input type="radio" name="notif-${notifType}-${role}-channel" value="push" class="notif-channel" data-type="${notifType}" data-role="${role}" ${disPush} style="${fadePush}" />
          <span style="font-size: 0.75rem; ${isPushDisabledForType ? 'text-decoration: line-through; opacity: 0.5;' : ''}">Push</span>
        </label>
      </div>
    </div>
  `;
}

function renderNotificationTable() {
  const tbody = document.getElementById("notif-table-body");
  if (!tbody) return;
  const isOwner = currentUser && currentUser.role === "owner";
  const badgeEl = document.getElementById("notif-owner-badge");

  if (badgeEl) badgeEl.classList.toggle("hidden", !isOwner);

  const notifLabels = {
    "envelopes": { title: "Acúmulo de Envelopes (>= R$ 1.000)", desc: "Alerta de segurança ao atingir limite em trânsito" },
    "inv-inicio": { title: "Início de Inventário", desc: "Aviso de abertura do inventário mensal cego" },
    "inv-fim": { title: "Conclusão de Inventário", desc: "Confirmação de finalização das contagens" },
    "nfe": { title: "Conferência de NF-e", desc: "Início e fim do recebimento/conferência de notas" },
    "divergencia": { title: "Divergência de Fundo de Caixa", desc: "Aviso de diferença no fechamento/abertura (Push desativado temporariamente)" },
    "meta-lembrete": { title: "Lembrete de Meta Hora a Hora", desc: "Aviso minutos antes do horário de cada intervalo" },
    "meta-atraso": { title: "Atraso na Meta Hora a Hora", desc: "Resumo de fim de dia com os intervalos perdidos, por operação" },
    "fechamento": { title: "Fechamento de Caixa", desc: "Aviso a cada fechamento de caixa registrado" },
    "abertura": { title: "Abertura de Unidade", desc: "Alerta em tempo real a cada abertura de caixa realizada" },
    "visao-19h": { title: "Visão Geral das 19h", desc: "Resumo diário automático às 19:00 com meta, faturamento e sessões/locações" },
    "nfe-pendente": { title: "Nova NFE a Conferir (Owner)", desc: "Aviso exclusivo para Owner de nova nota fiscal pendente de conferência" }
  };

  const prefs = loadNotificationPrefs();

  tbody.innerHTML = "";

  Object.keys(DEFAULT_NOTIF_PREFS).forEach(notifType => {
    const label = notifLabels[notifType];
    const tr = document.createElement("tr");

    tr.innerHTML = `
      <td class="py-4 px-4">
        <div class="font-bold">${label.title}</div>
        <div class="text-xs text-muted">${label.desc}</div>
      </td>
      <td class="py-4 px-4">${renderNotifRoleCell(notifType, "colab", isOwner)}</td>
      <td class="py-4 px-4">${renderNotifRoleCell(notifType, "lider", isOwner)}</td>
      <td class="py-4 px-4">${renderNotifRoleCell(notifType, "owner", isOwner)}</td>
    `;

    tbody.appendChild(tr);
  });

  // Carregar preferências salvas (ativo/inativo + canal por perfil)
  Object.keys(prefs).forEach(notifType => {
    ["colab", "lider", "owner"].forEach(role => {
      const checkbox = document.getElementById(`notif-${notifType}-${role}`);
      // Uma configuração antiga pode ter Líder/Owner marcados no lembrete de
      // meta; a regra atual não envia para eles, então a tela também não mostra.
      if (checkbox) checkbox.checked = !tipoExclusivoDaOperadora(notifType, role) && !!prefs[notifType][role];

      let channel = prefs[notifType][`${role}_ch`] || "email";
      if (notifType === "divergencia" && channel === "push") {
        channel = "email";
      }
      const radio = document.querySelector(`input.notif-channel[name="notif-${notifType}-${role}-channel"][value="${channel}"]`);
      if (radio) radio.checked = true;
    });
  });

  renderNotifMasterSwitch(isOwner);
}

// Chave mestra: reflete o estado atual e suspende visualmente as regras quando desligada
function renderNotifMasterSwitch(isOwner) {
  const toggle = document.getElementById("config-toggle-notificacoes-ativas");
  if (!toggle) return;

  const ativo = loadNotifMasterEnabled();
  toggle.checked = ativo;
  toggle.disabled = !isOwner;
  toggle.style.opacity = isOwner ? "" : "0.5";

  const statusEl = document.getElementById("notif-master-status");
  if (statusEl) {
    statusEl.textContent = ativo ? "Ativado" : "Desativado";
    statusEl.classList.toggle("text-ink-strong", ativo);
    statusEl.classList.toggle("text-muted", !ativo);
  }

  const tbody = document.getElementById("notif-table-body");
  if (tbody) {
    tbody.style.opacity = ativo ? "" : "0.45";
    tbody.title = ativo ? "" : "Ative a chave mestra acima para que estas regras entrem em vigor.";
  }
}

function setupNotificationEvents() {
  const btnSave = document.getElementById("config-btn-save-notificacoes");
  if (!btnSave) return;

  btnSave.addEventListener("click", () => {
    if (currentUser && currentUser.role !== "owner") {
      showToast("Apenas Owners podem modificar as preferências de notificações.", "erro");
      return;
    }

    const prefs = {};

    // Ler todos os checkboxes e canais de rádio, montando o objeto de preferências
    Object.keys(DEFAULT_NOTIF_PREFS).forEach(notifType => {
      const colab = document.getElementById(`notif-${notifType}-colab`);
      const lider = document.getElementById(`notif-${notifType}-lider`);
      const owner = document.getElementById(`notif-${notifType}-owner`);

      const colab_ch = document.querySelector(`input[name="notif-${notifType}-colab-channel"]:checked`)?.value || "email";
      const lider_ch = document.querySelector(`input[name="notif-${notifType}-lider-channel"]:checked`)?.value || "email";
      const owner_ch = document.querySelector(`input[name="notif-${notifType}-owner-channel"]:checked`)?.value || "email";

      prefs[notifType] = {
        colab: colab ? colab.checked : true,
        lider: lider ? lider.checked : true,
        owner: owner ? owner.checked : true,
        colab_ch: colab_ch,
        lider_ch: lider_ch,
        owner_ch: owner_ch
      };
    });

    const masterToggle = document.getElementById("config-toggle-notificacoes-ativas");
    saveNotificationPrefs(prefs, masterToggle ? masterToggle.checked : false);
  });

  const masterToggle = document.getElementById("config-toggle-notificacoes-ativas");
  if (masterToggle) {
    masterToggle.addEventListener("change", () => {
      const isOwner = currentUser && currentUser.role === "owner";
      const statusEl = document.getElementById("notif-master-status");
      if (statusEl) statusEl.textContent = masterToggle.checked ? "Ativado (não salvo)" : "Desativado (não salvo)";
      const tbody = document.getElementById("notif-table-body");
      if (tbody) tbody.style.opacity = masterToggle.checked ? "" : "0.45";
      if (!isOwner) masterToggle.checked = loadNotifMasterEnabled();
    });
  }
}

function updatePinDots(inputEl, dotsContainerId) {
  const container = document.getElementById(dotsContainerId);
  if (!container) return;
  const dots = container.querySelectorAll(".pin-dot");
  const len = inputEl.value.length;
  dots.forEach((dot, index) => {
    if (index < len) {
      dot.classList.add("filled");
    } else {
      dot.classList.remove("filled");
    }
  });
}

function setupPinDotsEventHandlers() {
  const loginPinInput = document.getElementById("login-pin");
  const loginPinConfirmInput = document.getElementById("login-pin-confirm");
  const sessionPinInput = document.getElementById("session-pin");

  const pinInputsSetup = [
    { input: loginPinInput, dots: "pin-dots-login" },
    { input: loginPinConfirmInput, dots: "pin-dots-confirm" },
    { input: sessionPinInput, dots: "pin-dots-session" }
  ];
  
  pinInputsSetup.forEach(setup => {
    if (setup.input) {
      const container = document.getElementById(setup.dots);
      if (container) {
        container.addEventListener("click", () => {
          setup.input.focus();
        });
      }
      setup.input.addEventListener("input", () => {
        updatePinDots(setup.input, setup.dots);
        autoSubmitPinSeCompleto(setup.input);
      });
    }
  });
}

// Assim que o PIN (4 dígitos) é digitado, envia sozinho — sem precisar de
// Enter nem clicar em "Entrar". No cadastro de PIN novo, só envia quando os
// dois campos (PIN + confirmação) já estiverem completos.
function autoSubmitPinSeCompleto(input) {
  if (input.value.trim().length !== 4) return;

  if (input.id === "session-pin") {
    document.getElementById("session-unlock").click();
    return;
  }

  if (input.id === "login-pin") {
    const ehCriacao = !loginPinConfirmWrap.classList.contains("hidden");
    if (ehCriacao) {
      if (loginPinConfirmInput.value.trim().length === 4) loginEntrarBtn.click();
    } else {
      loginEntrarBtn.click();
    }
    return;
  }

  if (input.id === "login-pin-confirm") {
    if (loginPinInput.value.trim().length === 4) loginEntrarBtn.click();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  setupPinDotsEventHandlers();
  inicializarAutosaveForm();
  registrarLimparErroAoDigitar();
  inicializarImportedNfs();
  renderNotificationTable();
  setupNotificationEvents();

  // Carrega a biblioteca de consulta de códigos de barras (Codbarra_Consulta.csv)
  // para permitir o fallback CodBarra → CodProduto na conferência e no inventário
  carregarCodBarraConsulta();
  
  // Aguarda o servidor retornar e re-renderiza a galeria de NF-es
  const tentarRenderGaleria = () => {
    if (typeof renderNfCardsGallery === 'function') renderNfCardsGallery();
  };
  // Renderiza imediatamente com dados locais, e novamente após servidor responder
  tentarRenderGaleria();
  setTimeout(tentarRenderGaleria, 1500);
  setTimeout(tentarRenderGaleria, 4000);
  
  const nfFileEl = document.getElementById('nf-file');
  if (nfFileEl) nfFileEl.addEventListener('change', handleNfFileUpload);

  // Inicializar Drag and Drop para o Painel de NF-e
  const nfDropZone = document.getElementById('nf-drop-zone');
  if (nfDropZone) {
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
      nfDropZone.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
      }, false);
    });

    ['dragenter', 'dragover'].forEach(eventName => {
      nfDropZone.addEventListener(eventName, () => {
        nfDropZone.classList.add('border-accent', 'bg-surface-1');
        nfDropZone.classList.remove('border-subtle');
      }, false);
    });

    ['dragleave', 'dragend', 'drop'].forEach(eventName => {
      nfDropZone.addEventListener(eventName, () => {
        nfDropZone.classList.remove('border-accent', 'bg-surface-1');
        nfDropZone.classList.add('border-subtle');
      }, false);
    });

    nfDropZone.addEventListener('drop', (e) => {
      const dt = e.dataTransfer;
      const files = dt.files;
      if (files && files.length > 0) {
        handleNfFiles(Array.from(files));
      }
    }, false);
  }

  const nfSearchInput = document.getElementById('nf-search-input');
  if (nfSearchInput) {
    nfSearchInput.addEventListener('input', (e) => {
      nfSearchQuery = e.target.value.trim().toLowerCase();
      renderNfTable();
    });
  }

  const nfStatusFilterGroup = document.getElementById('nf-status-filter-group');
  if (nfStatusFilterGroup) {
    nfStatusFilterGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.nf-filter-btn');
      if (btn) {
        const filterVal = btn.getAttribute('data-nf-filter');
        if (filterVal) setNfStatusFilter(filterVal);
      }
    });
  }

  const searchInput = document.getElementById('search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value.trim().toLowerCase();
      renderTable();
    });
  }

  const filterAll = document.getElementById('filter-all');
  if (filterAll) filterAll.addEventListener('click', () => setFilter('all'));
  const filterRed = document.getElementById('filter-red');
  if (filterRed) filterRed.addEventListener('click', () => setFilter('red'));
  const filterOrange = document.getElementById('filter-orange');
  if (filterOrange) filterOrange.addEventListener('click', () => setFilter('orange'));
  const filterGreen = document.getElementById('filter-green');
  if (filterGreen) filterGreen.addEventListener('click', () => setFilter('green'));
  const filterVencidos = document.getElementById('filter-vencidos');
  if (filterVencidos) filterVencidos.addEventListener('click', () => setFilter('vencidos'));

  const storeSelectors = document.querySelectorAll('.store-selector, #store-selector');
  if (storeSelectors.length > 0) {
    currentStore = storeSelectors[0].value || '9175';
    storeSelectors.forEach(sel => {
      sel.value = currentStore;
      aplicarCorOperacaoSelect(sel);
      sel.addEventListener('change', (e) => {
        currentStore = e.target.value;
        document.querySelectorAll('.store-selector, #store-selector').forEach(s => {
          s.value = currentStore;
          aplicarCorOperacaoSelect(s);
        });
        loadInventoryForCurrentStore();
        if (typeof renderTable === 'function') renderTable();
        if (typeof renderNfCardsGallery === 'function') renderNfCardsGallery();
        // Busca no servidor o que as outras pessoas já contaram nesta loja
        if (typeof sincronizarInventarioDaLoja === 'function') sincronizarInventarioDaLoja(currentStore);
        showToast(`Operação ativa alterada para Operação ${currentStore}`, 'info');
      });
    });
  }
  loadInventoryForCurrentStore();
  // O inventário agora é compartilhado: sobe o que este aparelho tinha guardado
  // e puxa o que as outras colaboradoras já contaram.
  if (typeof iniciarSincronizacaoDoInventario === 'function') iniciarSincronizacaoDoInventario();

  const btnExport = document.getElementById('btn-export');
  if (btnExport) btnExport.addEventListener('click', exportExcel);

  const btnNfWhatsapp = document.getElementById('btn-nf-whatsapp');
  if (btnNfWhatsapp) btnNfWhatsapp.addEventListener('click', notificarWhatsappGestao);

  const btnToggleNfScanner = document.getElementById('btn-toggle-nf-scanner');
  if (btnToggleNfScanner) btnToggleNfScanner.addEventListener('click', toggleNfScanner);

  const btnBackGallery = document.getElementById('btn-back-to-gallery');
  if (btnBackGallery) btnBackGallery.addEventListener('click', backToNfGallery);

  const btnConferirSel = document.getElementById('btn-conferir-selecionadas');
  if (btnConferirSel) btnConferirSel.addEventListener('click', () => {
    if (selectedNfNumbers.length > 0) {
      openNfConferenceDirectScanner(selectedNfNumbers);
    }
  });

  const btnConcluirConf = document.getElementById('btn-concluir-conferencia');
  if (btnConcluirConf) btnConcluirConf.addEventListener('click', concluirConferenciaAtiva);

  // --- Consulta de NF-e Arquivadas (notas concluídas há mais de 3 dias, ocultas da galeria) ---
  const btnAbrirArquivadas = document.getElementById('btn-abrir-nf-arquivadas');
  if (btnAbrirArquivadas) btnAbrirArquivadas.addEventListener('click', abrirModalNfArquivadas);

  const btnFecharArquivadas = document.getElementById('btn-fechar-nf-arquivadas');
  if (btnFecharArquivadas) btnFecharArquivadas.addEventListener('click', () => {
    document.getElementById('modal-nf-arquivadas').classList.add('hidden');
  });

  const buscaArquivadas = document.getElementById('nf-arquivadas-busca');
  if (buscaArquivadas) buscaArquivadas.addEventListener('input', () => renderNfArquivadasList(buscaArquivadas.value));

  // --- Scanner do Inventário de Estoque ---
  // Usa a mesma regra de prioridade: CodBarra → CSV → CodProduto
  inicializarScannerInventario();
  inicializarInsercaoManualInventario();

  checkMonthlyInventoryAlert();
  inicializarMetasImportTab();
});

// Listener de Inserção Manual de Produto no Inventário
function inicializarInsercaoManualInventario() {
  const inputCodigo = document.getElementById("inv-manual-codigo");
  const inputDescricao = document.getElementById("inv-manual-descricao");
  const inputValidade = document.getElementById("inv-manual-validade");
  const inputQuantidade = document.getElementById("inv-manual-quantidade");
  const btnAdicionar = document.getElementById("btn-inv-manual-adicionar");
  const btnLeitorFisico = document.getElementById("btn-inv-leitor-fisico");

  if (!inputCodigo || !btnAdicionar) return;

  // Leitor físico de código de barras: funciona como teclado, digitando o
  // código e enviando Enter ao final. Basta focar o campo e capturar o Enter.
  // Com o leitor ativo, o Enter é hands-free: usa a MESMA resolução e as
  // mesmas regras de bipe da câmera (onInventarioScanSuccess/resolverCodigoBipado
  // → CodBarra → CSV → CodProduto, beep, vibração, cartão de feedback), em vez
  // de exigir validade/quantidade preenchidas a cada leitura como no botão
  // "Adicionar" manual — que continua disponível pra digitação sem leitor.
  let leitorFisicoAtivo = false;

  // Em aparelho de toque não há leitor USB: o mesmo botão abre a câmera,
  // reaproveitando o fluxo de "Ler código de barras" do topo da aba.
  const usaCamera = () => document.documentElement.dataset.pointer === "coarse";

  if (btnLeitorFisico) {
    if (usaCamera()) {
      btnLeitorFisico.innerHTML = '<svg class="ico-svg" aria-hidden="true"><use href="#ico-camera"></use></svg> Ler com a câmera';
    }
    btnLeitorFisico.addEventListener("click", () => {
      if (usaCamera()) {
        const container = document.getElementById("scanner-container");
        if (container.classList.contains("hidden")) {
          document.getElementById("btn-toggle-scanner").click();
        }
        container.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      leitorFisicoAtivo = !leitorFisicoAtivo;
      btnLeitorFisico.classList.toggle("ring-2", leitorFisicoAtivo);
      btnLeitorFisico.classList.toggle("ring-success", leitorFisicoAtivo);
      btnLeitorFisico.innerHTML = leitorFisicoAtivo
        ? '<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-dot"></use></svg> Leitor Ativo — Aguardando Leitura'
        : '<svg class="ico-svg" aria-hidden="true"><use href="#ico-barcode"></use></svg> Ativar Leitor Físico';
      if (leitorFisicoAtivo) {
        inputCodigo.focus();
      }
    });
  }

  inputCodigo.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (!leitorFisicoAtivo) return;

    const cleanCode = inputCodigo.value.trim();
    if (!cleanCode) return;

    onInventarioScanSuccess(cleanCode);

    inputCodigo.value = "";
    inputDescricao.value = "";
    setTimeout(() => inputCodigo.focus(), 0);
  });

  // Evento de digitação no campo código/EAN para buscar descrição
  inputCodigo.addEventListener("input", () => {
    const cleanCode = inputCodigo.value.trim();
    if (!cleanCode) {
      inputDescricao.value = "";
      return;
    }

    let codProd = null;
    let desc = null;

    if (codBarraParaCodProd[cleanCode]) {
      codProd = codBarraParaCodProd[cleanCode];
      desc = codBarraParaDesc[cleanCode] || codProdParaDesc[codProd] || null;
    } else if (codProdParaDesc[cleanCode]) {
      codProd = cleanCode;
      desc = codProdParaDesc[cleanCode];
    }

    if (desc) {
      inputDescricao.value = desc;
    } else {
      inputDescricao.value = "Produto não cadastrado";
    }
  });

  btnAdicionar.addEventListener("click", () => {
    const cleanCode = inputCodigo.value.trim();
    const desc = inputDescricao.value.trim();
    const validadeVal = inputValidade.value;
    const qtdVal = inputQuantidade.value.trim();

    if (!cleanCode) {
      showToast("Por favor, informe o código do produto ou EAN.", "erro");
      return;
    }

    if (!desc || desc === "Produto não cadastrado") {
      showToast("Código do produto não encontrado no sistema.", "erro");
      return;
    }

    if (!validadeVal) {
      showToast("Por favor, selecione a validade.", "erro");
      return;
    }

    if (!qtdVal || Number(qtdVal) <= 0) {
      showToast("Por favor, informe uma quantidade válida.", "erro");
      return;
    }

    let codProd = cleanCode;
    let ean = "";
    if (codBarraParaCodProd[cleanCode]) {
      codProd = codBarraParaCodProd[cleanCode];
      ean = cleanCode;
    } else if (codProdParaDesc[cleanCode]) {
      ean = codProdParaCodBarra[cleanCode] || "";
    }

    const dValidade = new Date(validadeVal + "T12:00:00");
    const dToday = new Date();
    dToday.setHours(0, 0, 0, 0);
    const diffTime = dValidade.getTime() - dToday.getTime();
    const daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    // Verificar se já existe no inventário atual
    const jaExiste = products.find(prod => prod.code === codProd);
    if (jaExiste) {
      const atual = jaExiste.countedQty === '' ? 0 : Number(jaExiste.countedQty);
      jaExiste.countedQty = (atual + Number(qtdVal)).toString();
      jaExiste.validade = dValidade;
      jaExiste.daysRemaining = daysRemaining;
      dbBridge.saveInventoryItem(currentStore, jaExiste);
    } else {
      const novoProduto = {
        code: codProd,
        barras: ean,
        description: desc,
        validade: dValidade,
        daysRemaining: daysRemaining,
        countedQty: qtdVal,
        dataEntrada: "",
        qtdEntradaUnidades: 0,
        qtdEntradaCaixas: 0
      };
      products.push(novoProduto);
      dbBridge.saveInventoryItem(currentStore, novoProduto);
    }

    triggerInventoryStartedNotification();
    renderTable();

    showToast(`✅ ${desc} adicionado com sucesso!`, "sucesso");

    // Limpar os campos do form manual
    inputCodigo.value = "";
    inputDescricao.value = "";
    inputValidade.value = "";
    inputQuantidade.value = "";
  });
}


function loadInventoryForCurrentStore() {
  const savedItems = dbBridge.getInventarioLoja(currentStore);
  const now = new Date();
  const dToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  // Auto-alimentar o inventário com produtos de notas fiscais que estão com ENTRADA OK ou concluídas para esta loja
  if (typeof importedNfs === 'object' && importedNfs !== null) {
    Object.keys(importedNfs).forEach(numNF => {
      const nf = importedNfs[numNF];
      if (!nf) return;
      const targetStore = (nf.info && nf.info.targetStore) ? nf.info.targetStore : currentStore;
      if (targetStore !== currentStore) return;
      // Contagem ainda em rascunho só entra no estoque ao concluir.
      if (nf._pendente) return;

      const totalItens = nf.products ? nf.products.length : 0;
      let conferidosCount = 0;
      let faltasCount = 0;
      if (nf.products) {
        nf.products.forEach(p => {
          if (p.countedQty !== '') conferidosCount++;
          const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
          if (counted < p.nfQty) faltasCount += (p.nfQty - counted);
        });
      }

      const isOk = (conferidosCount === totalItens && totalItens > 0 && faltasCount === 0);
      const isConcluded = !!(nf.info && nf.info.concluidaEm);

      if (isOk || isConcluded) {
        if (nf.products) {
          // O código pode se repetir em várias linhas: a entrada é a soma delas.
          const porCodigo = new Map();
          nf.products.forEach(linha => {
            const caixas = Number(linha.countedQty) || 0;
            if (caixas <= 0) return;

            // Recalcula o multiplicador a partir da descrição (sufixo "...100UN" etc.), com
            // fallback pro boxMultiplier salvo na importação da NF-e — mesma regra usada em
            // autoCreditNfProductToInventory, pra "QTD Inventariada" nunca ficar presa em
            // caixas x1 quando a descrição não bateu no momento da importação original.
            const multiplier = detectBoxMultiplier(null, linha.description || '') || linha.boxMultiplier || 1;
            const soma = porCodigo.get(String(linha.code)) || { p: linha, unidades: 0, caixas: 0, creditado: false };
            soma.unidades += Math.round(caixas * multiplier);
            soma.caixas += caixas;
            soma.creditado = soma.creditado || !!linha.stockCreditApplied;
            porCodigo.set(String(linha.code), soma);
          });
          porCodigo.forEach(({ p, unidades: totalUnits, caixas: countedBoxes, creditado }) => {
            const key = `cacaushow_db_inventory_${currentStore}_${p.code}`;
            const localData = localStorage.getItem(key);
            let invProd = null;
            if (localData) {
              try { invProd = JSON.parse(localData); } catch (e) {}
            }

            // Já creditado e sem linha = baixa dada (ou ainda não veio do servidor): não recriar.
            if (!invProd && creditado) return;

            if (!invProd) {
              invProd = {
                code: p.code,
                barras: p.barras,
                description: p.description,
                validade: p.validade,
                daysRemaining: p.daysRemaining,
                countedQty: String(totalUnits),
                dataEntrada: nf.info.emissao,
                qtdEntradaUnidades: totalUnits,
                qtdEntradaCaixas: countedBoxes
              };
              dbBridge.saveInventoryItem(currentStore, invProd);
              savedItems.push(invProd);
            } else if (invProd.qtdEntradaUnidades !== totalUnits || invProd.qtdEntradaCaixas !== countedBoxes || !invProd.dataEntrada) {
              // Só regulariza a QTD Inventariada se ela ainda não foi ajustada manualmente
              // (vazia ou igual à entrada antiga/errada) — não sobrescreve contagem física real.
              const countedQtyVazia = invProd.countedQty === '' || invProd.countedQty === undefined || invProd.countedQty === null;
              const countedQtyBatiaComEntradaAntiga = Number(invProd.countedQty) === Number(invProd.qtdEntradaUnidades || 0);
              if (countedQtyVazia || countedQtyBatiaComEntradaAntiga) {
                invProd.countedQty = String(totalUnits);
              }

              invProd.dataEntrada = nf.info.emissao;
              invProd.qtdEntradaUnidades = totalUnits;
              invProd.qtdEntradaCaixas = countedBoxes;
              dbBridge.saveInventoryItem(currentStore, invProd);

              const existing = savedItems.find(item => item.code === p.code);
              if (existing) {
                existing.countedQty = invProd.countedQty;
                existing.dataEntrada = nf.info.emissao;
                existing.qtdEntradaUnidades = totalUnits;
                existing.qtdEntradaCaixas = countedBoxes;
              } else {
                savedItems.push(invProd);
              }
            }
          });
        }
      }
    });
  }

  products = savedItems.map(item => {
    let daysRemaining = null;
    let validadeDate = item.validade ? new Date(item.validade) : null;
    if (validadeDate && !isNaN(validadeDate.getTime())) {
      const dVal = new Date(validadeDate.getFullYear(), validadeDate.getMonth(), validadeDate.getDate());
      const diffTime = dVal.getTime() - dToday.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }
    return {
      code: item.code,
      barras: item.barras || '',
      description: item.description || 'Produto',
      validade: validadeDate,
      daysRemaining: daysRemaining,
      countedQty: item.countedQty !== undefined ? item.countedQty : '',
      dataEntrada: item.dataEntrada || '',
      qtdEntradaUnidades: item.qtdEntradaUnidades || 0,
      qtdEntradaCaixas: item.qtdEntradaCaixas || 0
    };
  });
}

// ==========================================================================
// FEEDBACK MOBILE DE BIPAGEM (NF-e e Inventário) — casca compacta only
// --------------------------------------------------------------------------
// A câmera e a lógica de leitura já eram reais (Html5Qrcode + resolverCodigoBipado,
// ver onNfScanSuccess/onInventarioScanSuccess); o que faltava era uma resposta
// visual pensada pra tela pequena — no desktop, a confirmação é a própria
// linha da tabela, que a página rola até e foca; em 375px essa tabela some
// (ver .density-compact .table-wrap em style.css) e a colaboradora perderia
// o feedback de "bipei, contou?" a cada leitura. Este bloco fecha esse vão:
// um cartão "+1" que aparece por leitura, uma lista dos últimos bipes, e um
// flash na moldura da câmera (mesma animação do design publicado).
// Zero fetch novo — cada leitura já estava indo pro servidor via
// saveNfQuantity/dbBridge.saveInventoryItem; isto só lê o mesmo resultado.
// ==========================================================================
const BIPE_RECENTES_MAX = 5;
let nfBipesRecentes = [];
let invBipesRecentes = [];
let ultimoBipeNf = null;  // { code, nfNum } — alvo do botão Desfazer
let ultimoBipeInv = null; // { code }         — alvo do botão Desfazer

// Reinicia a animação mesmo em bipes consecutivos rápidos (remover e
// reaplicar a classe no mesmo frame não reinicia keyframes já em curso —
// forçar um reflow com offsetWidth entre as duas chamadas resolve isso).
function flashScanner(containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.classList.remove("scan-flash");
  void el.offsetWidth;
  el.classList.add("scan-flash");
  clearTimeout(el._flashTimer);
  el._flashTimer = setTimeout(() => el.classList.remove("scan-flash"), 600);

  const badge = document.getElementById(containerId + "-check");
  if (!badge) return;
  badge.classList.remove("hidden");
  clearTimeout(badge._hideTimer);
  badge._hideTimer = setTimeout(() => badge.classList.add("hidden"), 550);
}

// `prefixo` é "nf" ou "inv" — decide em quais elementos (#nf-bipe-card,
// #inv-bipe-card, ...) a leitura aparece. Os elementos só existem dentro do
// painel mobile de cada aba; se a aba nem foi montada ainda, os `if` abaixo
// fazem a função virar no-op em vez de lançar erro.
// `code`/`nfNum` alimentam o stepper +/- e o input de quantidade do cartão —
// sem eles não dá pra saber qual produto (e, no caso de NF-e, qual nota)
// ajustar quando o usuário mexe no stepper. Na NF-e, `code` é o índice da linha.
function renderBipeFeedback(prefixo, { nome, ean, qtd, code, nfNum }) {
  const card = document.getElementById(prefixo + "-bipe-card");
  if (!card) return;
  card.classList.remove("hidden");
  card.innerHTML = `
    <div class="bipe-feedback-topo">
      <span class="bipe-feedback-qtd">+1</span>
      <div class="bipe-feedback-body">
        <span class="bipe-feedback-nome">${nome}</span>
        <span class="bipe-feedback-ean">EAN ${ean || "—"}</span>
      </div>
    </div>
    <div class="bipe-feedback-stepper">
      <span class="bipe-feedback-stepper-label">Contado</span>
      <div class="bipe-stepper-controls">
        <button type="button" class="bipe-stepper-btn" data-delta="-1" aria-label="Diminuir quantidade contada">−</button>
        <input type="number" class="bipe-stepper-input" value="${qtd}" min="0" inputmode="numeric" aria-label="Quantidade contada">
        <button type="button" class="bipe-stepper-btn" data-delta="1" aria-label="Aumentar quantidade contada">+</button>
      </div>
    </div>
    <button type="button" class="btn-secondary bipe-btn-desfazer">Desfazer</button>
  `;
  card.querySelector(".bipe-btn-desfazer").onclick = () => {
    if (prefixo === "nf") desfazerUltimoBipeNf();
    else desfazerUltimoBipeInv();
  };

  const input = card.querySelector(".bipe-stepper-input");
  const aplicarQtd = (novoValor) => {
    const valorFinal = Math.max(0, Math.round(Number(novoValor) || 0));
    input.value = valorFinal;
    ajustarQtdBipe(prefixo, code, valorFinal, nfNum);
  };
  card.querySelectorAll(".bipe-stepper-btn").forEach(btn => {
    btn.onclick = () => aplicarQtd(Number(input.value || 0) + Number(btn.dataset.delta));
  });
  input.onchange = () => aplicarQtd(input.value);

  atualizarListaBipeRecentes(prefixo);
}

// Ajusta a quantidade contada direto pelo stepper/input do cartão de
// feedback do bipe — sem precisar abrir a tabela ou os cartões da lista.
// Reusa o MESMO caminho de gravação que cada contexto já tinha (dbBridge.
// saveInventoryItem no Inventário, saveNfQuantity na NF-e), pra não duplicar
// a lógica de save/notificação/debounce que cada um carrega consigo.
function ajustarQtdBipe(prefixo, code, novoValor, nfNum) {
  if (code === undefined || code === null || code === "") return;
  const valorStr = novoValor.toString();

  if (prefixo === "nf") {
    saveNfQuantity(code, valorStr, nfNum);
    if (nfBipesRecentes[0] && nfBipesRecentes[0].idx === code && nfBipesRecentes[0].nfNum === nfNum) nfBipesRecentes[0].qtd = valorStr;
  } else {
    const p = products.find(prod => prod.code === code);
    if (!p) return;
    p.countedQty = valorStr;
    dbBridge.saveInventoryItem(currentStore, p);
    triggerInventoryStartedNotification();
    renderTable();
    if (invBipesRecentes[0] && invBipesRecentes[0].code === code) invBipesRecentes[0].qtd = valorStr;
  }

  atualizarListaBipeRecentes(prefixo);
}

function atualizarListaBipeRecentes(prefixo) {
  const lista = document.getElementById(prefixo + "-bipe-lista");
  if (!lista) return;
  const recentes = prefixo === "nf" ? nfBipesRecentes : invBipesRecentes;
  if (!Array.isArray(recentes)) return;
  lista.innerHTML = recentes.map(r => {
    if (!r) return '';
    return `
      <div class="bipe-item-recente">
        <span class="bipe-item-qtd">${r.qtd !== undefined && r.qtd !== null ? r.qtd : 0}</span>
        <span class="bipe-item-nome">${r.nome || 'Produto'}</span>
      </div>
    `;
  }).join("");
}

function desfazerUltimoBipeNf() {
  if (!ultimoBipeNf) return;
  const { idx, nfNum } = ultimoBipeNf;
  const nf = importedNfs[nfNum];
  const p = nf && nf.products[idx];
  if (!p) return;
  const atual = p.countedQty === "" ? 0 : Number(p.countedQty);
  saveNfQuantity(idx, Math.max(0, atual - 1).toString(), nfNum);
  nfBipesRecentes.shift();
  ultimoBipeNf = null;
  document.getElementById("nf-bipe-card")?.classList.add("hidden");
  atualizarListaBipeRecentes("nf");
  showToast("Última leitura desfeita.", "info");
}

function desfazerUltimoBipeInv() {
  if (!ultimoBipeInv) return;
  const { code } = ultimoBipeInv;
  const p = products.find(prod => prod.code === code);
  if (!p) return;
  const atual = p.countedQty === "" ? 0 : Number(p.countedQty);
  p.countedQty = Math.max(0, atual - 1).toString();
  dbBridge.saveInventoryItem(currentStore, p);
  renderTable();
  invBipesRecentes.shift();
  ultimoBipeInv = null;
  document.getElementById("inv-bipe-card")?.classList.add("hidden");
  atualizarListaBipeRecentes("inv");
  showToast("Última leitura desfeita.", "info");
}

// ==========================================================================
// SCANNER DO INVENTÁRIO DE ESTOQUE
// Usa a mesma regra de prioridade do resolverCodigoBipado:
//   1º) CodBarra (EAN lido da câmera)
//   2º) Fallback CSV: CodBarra → CodProd
//   3º) Fallback: CodProduto direto (etiqueta da caixa)
// ==========================================================================
function inicializarScannerInventario() {
  const btnToggle = document.getElementById('btn-toggle-scanner');
  const scannerContainer = document.getElementById('scanner-container');
  const scannerBtnText = document.getElementById('scanner-btn-text');

  if (!btnToggle || !scannerContainer) return;

  btnToggle.addEventListener('click', () => {
    if (scannerContainer.classList.contains('hidden')) {
      // Ativar câmera do inventário
      scannerContainer.classList.remove('hidden');
      if (scannerBtnText) scannerBtnText.textContent = 'Fechar câmera';
      iniciarScannerInventario();
    } else {
      // Desativar câmera do inventário
      scannerContainer.classList.add('hidden');
      if (scannerBtnText) scannerBtnText.textContent = 'Ler código de barras';
      pararScannerInventario();
    }
  });
}

function iniciarScannerInventario(cameraId = null) {
  if (typeof Html5Qrcode === 'undefined') {
    showToast('Biblioteca de leitura não carregada.', 'erro');
    return;
  }
  if (!window.isSecureContext) {
    showToast('Câmera requer conexão segura (HTTPS).', 'erro');
    return;
  }

  if (!html5QrCode) {
    html5QrCode = new Html5Qrcode('reader');
  }

  const config = { fps: 15, qrbox: { width: 300, height: 180 } };

  const startWith = cameraId
    ? html5QrCode.start({ deviceId: { exact: cameraId } }, config, onInventarioScanSuccess, () => {})
    : html5QrCode.start({ facingMode: 'environment' }, config, onInventarioScanSuccess, () => {});

  startWith.catch(err => {
    console.warn('[Inventário Scanner] Erro ao iniciar câmera:', err);
    const errStr = String(err && (err.name || err.message || err)).toLowerCase();
    if (errStr.includes("notallowederror") || errStr.includes("permission") || errStr.includes("dismissed") || errStr.includes("denied")) {
      showToast('Permissão de câmera negada ou cancelada. Habilite o acesso à câmera no seu navegador.', 'erro');
      return;
    }
    // Fallback: lista câmeras e tenta a traseira
    Html5Qrcode.getCameras().then(cameras => {
      if (!cameras || cameras.length === 0) {
        showToast('Nenhuma câmera encontrada.', 'erro');
        return;
      }
      const traseira = cameras.find(c => {
        const l = c.label.toLowerCase();
        return l.includes('back') || l.includes('traseira') || l.includes('rear') || l.includes('environment');
      });
      const cam = traseira || cameras[cameras.length - 1];
      html5QrCode.start({ deviceId: { exact: cam.id } }, config, onInventarioScanSuccess, () => {})
        .catch(e => {
          console.error('[Inventário Scanner] Falha total:', e);
          showToast('Não foi possível acessar a câmera. Verifique as permissões.', 'erro');
        });
    }).catch(() => {
      showToast('Erro ao listar câmeras.', 'erro');
    });
  });
}

function pararScannerInventario() {
  if (html5QrCode && html5QrCode.isScanning) {
    html5QrCode.stop().catch(err => console.error('[Inventário Scanner] Erro ao parar:', err));
  }
}

/**
 * Callback chamado quando o scanner do Inventário lê um código com sucesso.
 * Prioridade de resolução:
 *   1º CodBarra (EAN) → 2º CSV CodBarra→CodProd → 3º CodProduto direto (etiqueta da caixa)
 * Se o produto não estiver no inventário atual, é adicionado automaticamente via CSV.
 */
function onInventarioScanSuccess(decodedText) {
  const cleanCode = decodedText.trim();

  const { produto: p, metodo } = resolverCodigoBipado(products, cleanCode);

  if (p) {
    if (navigator.vibrate) navigator.vibrate(150);
    playBeep('success');

    const atual = p.countedQty === '' ? 0 : Number(p.countedQty);
    p.countedQty = (atual + 1).toString();
    dbBridge.saveInventoryItem(currentStore, p);
    triggerInventoryStartedNotification();
    renderTable();

    flashScanner("scanner-container");
    ultimoBipeInv = { code: p.code };
    invBipesRecentes.unshift({ nome: p.description, qtd: p.countedQty, code: p.code });
    invBipesRecentes = invBipesRecentes.slice(0, BIPE_RECENTES_MAX);
    renderBipeFeedback("inv", { nome: p.description, ean: p.barras || '', qtd: p.countedQty, code: p.code });

    // A linha da tabela não existe pra rolar até ela na casca compacta — a
    // tabela some em favor do cartão de feedback acima (ver style.css).
    if (document.documentElement.dataset.density !== "compact") {
      setTimeout(() => {
        const rowInput = document.querySelector(`input.qty-input[data-code="${p.code}"]`);
        if (rowInput) {
          rowInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
          rowInput.focus();
          rowInput.select();
        }
      }, 100);
    }

    const metodoLabel = metodo !== 'CodBarra' ? ` (via ${metodo})` : '';
    showToast(`✅ ${p.description}${metodoLabel} — Qtd: ${p.countedQty}`, 'sucesso');
  } else {
    // Produto não está no inventário: tenta adicionar automaticamente via CSV
    adicionarProdutoAoInventarioPorScan(cleanCode);
  }
}

/**
 * Adiciona um produto ao inventário mensal a partir de um código bipado não encontrado.
 * Resolve o produto pelo CSV (CodBarra→CodProd ou CodProd direto) e cria a entrada,
 * deixando validade e quantidade em branco para o operador preencher.
 */
function adicionarProdutoAoInventarioPorScan(cleanCode) {
  let codProd = null;
  let ean     = '';
  let desc    = null;

  // Tenta resolver como EAN (CodBarra → CodProd)
  if (codBarraParaCodProd[cleanCode]) {
    codProd = codBarraParaCodProd[cleanCode];
    ean     = cleanCode;
    desc    = codBarraParaDesc[cleanCode] || codProdParaDesc[codProd] || null;
  }
  // Tenta resolver como CodProduto direto (etiqueta da caixa)
  else if (codProdParaDesc[cleanCode]) {
    codProd = cleanCode;
    ean     = codProdParaCodBarra[cleanCode] || '';
    desc    = codProdParaDesc[cleanCode];
  }

  if (!codProd || !desc) {
    if (navigator.vibrate) navigator.vibrate([100, 50, 100]);
    playBeep('error');
    showToast(`Código não cadastrado no sistema: ${cleanCode}`, 'erro');
    return;
  }

  // Previne duplicata por bipagem rápida (produto foi adicionado entre dois scans)
  const jaExiste = products.find(prod => prod.code === codProd);
  if (jaExiste) {
    const atual = jaExiste.countedQty === '' ? 0 : Number(jaExiste.countedQty);
    jaExiste.countedQty = (atual + 1).toString();
    dbBridge.saveInventoryItem(currentStore, jaExiste);
    renderTable();
    showToast(`✅ ${desc} — Qtd: ${jaExiste.countedQty}`, 'sucesso');
    return;
  }

  const novoProduto = {
    code: codProd,
    barras: ean,
    description: desc,
    validade: null,
    daysRemaining: null,
    countedQty: '',
    dataEntrada: '',
    qtdEntradaUnidades: 0,
    qtdEntradaCaixas: 0
  };

  invAguardandoContagem.add(novoProduto.code);
  products.push(novoProduto);
  dbBridge.saveInventoryItem(currentStore, novoProduto);
  triggerInventoryStartedNotification();
  renderTable();

  if (navigator.vibrate) navigator.vibrate([50, 30, 50]);
  playBeep('success');
  showToast(`➕ ${desc} adicionado ao inventário. Preencha a validade e a quantidade.`, 'sucesso');

  // Rola até a linha recém-adicionada e foca o campo de validade
  setTimeout(() => {
    const qtyInput = document.querySelector(`input.qty-input[data-code="${codProd}"]`);
    if (qtyInput) {
      const row = qtyInput.closest('tr');
      const validadeInput = row ? row.querySelector('.validade-input') : null;
      const target = validadeInput || qtyInput;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.focus();
    }
  }, 150);
}



function formatDate(dateObj) {
  if (!dateObj || isNaN(dateObj.getTime())) return '';
  const day = String(dateObj.getDate()).padStart(2, '0');
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const year = dateObj.getFullYear();
  return `${day}/${month}/${year}`;
}

function dateToInputVal(dateObj) {
  if (!dateObj || isNaN(dateObj.getTime())) return '';
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function setFilter(filterType) {
  currentFilter = filterType;
  renderTable();
}

function playBeep(type = 'success') {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.connect(gain);
    gain.connect(ctx.destination);

    if (type === 'success') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      gain.gain.setValueAtTime(0.1, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.00001, ctx.currentTime + 0.15);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.15);
    } else if (type === 'error') {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(220, ctx.currentTime);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.00001, ctx.currentTime + 0.3);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.3);
    }
  } catch (e) { }
}

function checkMonthlyInventoryAlert() {
  const currentDay = today.getDate();
  const currentMonth = today.toLocaleString('pt-BR', { month: 'long' });
  const capitalizedMonth = currentMonth.charAt(0).toUpperCase() + currentMonth.slice(1);

  const monthNameEl = document.getElementById('current-month-name');
  if (monthNameEl) monthNameEl.textContent = `${capitalizedMonth} / ${today.getFullYear()}`;

  const badgeEl = document.getElementById('monthly-deadline-badge');
  if (badgeEl) {
    if (currentDay > 25) {
      badgeEl.className = "px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-danger-soft text-ink animate-pulse shadow-md border border-danger";
      badgeEl.textContent = "⚠️ Atenção: prazo do dia 25 excedido!";
    } else if (currentDay >= 20) {
      badgeEl.className = "px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-warning-soft text-ink animate-pulse shadow-md border border-warning";
      badgeEl.textContent = `⚠️ Reta final (falta ${25 - currentDay} dia(s))`;
    } else {
      badgeEl.className = "px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-surface-3 text-ink border border-subtle";
      badgeEl.textContent = "Prazo: Dia 25";
    }
  }
}

function handleNfFileUpload(event) {
  const files = Array.from(event.target.files);
  handleNfFiles(files);
}

function handleNfFiles(files) {
  if (!currentUser || (currentUser.role !== 'owner' && currentUser.role !== 'consultora_dashboard')) {
    showToast("Apenas o Líder de Operações ou Owner podem fazer importação de NF-e.", "erro");
    return;
  }
  if (!files || files.length === 0) return;

  const infoEl = document.getElementById('nf-file-info');
  const progressBar = document.getElementById('nf-progress-bar');
  const progressLabel = document.getElementById('nf-progress-label');
  if (infoEl) {
    infoEl.classList.remove('hidden');
    infoEl.className = "mt-3 text-xs text-ink-muted font-mono";
    if (progressLabel) progressLabel.textContent = `Processando ${files.length} arquivo(s)... 0%`;
    if (progressBar) progressBar.style.width = '0%';
  }

  let processedCount = 0;
  let successCount = 0;
  let duplicateCount = 0;
  let errorCount = 0;

  const onProcessed = (status) => {
    processedCount++;
    if (status === 'success') successCount++;
    else if (status === 'duplicate') duplicateCount++;
    else errorCount++;

    const percent = Math.round((processedCount / files.length) * 100);
    if (progressBar) progressBar.style.width = `${percent}%`;
    if (progressLabel) progressLabel.textContent = `Processando... ${percent}% (${processedCount}/${files.length})`;

    if (processedCount === files.length) {
      if (activeNfNumber && importedNfs[activeNfNumber] && importedNfs[activeNfNumber].info && importedNfs[activeNfNumber].info.targetStore) {
        nfGalleryStoreFilter = importedNfs[activeNfNumber].info.targetStore;
      } else {
        nfGalleryStoreFilter = 'todas';
      }
      renderNfCardsGallery();
      
      if (infoEl) {
        infoEl.innerHTML = `
          Importação concluída!<br>
          ✅ ${successCount} importada(s) com sucesso<br>
          ⚠️ ${duplicateCount} já existente(s) ignorada(s)<br>
          ❌ ${errorCount} erro(s) ou formato inválido
        `;
        if (errorCount > 0) {
          infoEl.className = "mt-3 text-xs text-danger font-mono bg-danger-soft p-2.5 rounded-lg border border-danger text-left";
        } else if (successCount > 0) {
          infoEl.className = "mt-3 text-xs text-success font-mono bg-success-soft p-2.5 rounded-lg border border-success text-left";
        } else {
          infoEl.className = "mt-3 text-xs text-ink-muted font-mono bg-surface-3 p-2.5 rounded-lg border border-subtle text-left";
        }
      }

      if (errorCount === 0 && duplicateCount === 0 && successCount > 0) {
        showToast(`${successCount} Nota(s) Fiscal(is) importada(s) com sucesso!`, 'sucesso');
      } else if (successCount > 0 || duplicateCount > 0) {
        showToast(`Importação em lote concluída (${successCount} OK, ${duplicateCount} duplicados, ${errorCount} erros)`, 'info');
      } else if (errorCount > 0) {
        showToast(`Erro ao importar arquivos XML. Verifique o console ou detalhes.`, 'erro');
      }

      const nfFileEl = document.getElementById('nf-file');
      if (nfFileEl) nfFileEl.value = '';
    }
  };

  files.forEach(file => {
    const fileName = file.name.toLowerCase();
    if (fileName.endsWith('.xml')) {
      parseXmlNfe(file, onProcessed);
    } else if (fileName.endsWith('.xlsx') || fileName.endsWith('.xls')) {
      parseExcelNfe(file, onProcessed);
    } else {
      onProcessed('error');
    }
  });
}

function detectStoreFromRazaoSocial(razaoSocialText) {
  if (!razaoSocialText) return null;
  const text = razaoSocialText.toString().toUpperCase();
  if (text.includes('0001008056') || text.includes('IB ICOARACI') || text.includes('ICOARACI')) return '4304';
  if (text.includes('0001006495') || text.includes('IB COMERCIO DE DOCES CACAU LTDA') || text.includes('MARAMBAIA')) return '9175';
  return null;
}

function detectBoxMultiplier(detElement, xProdText) {
  const desc = xProdText.toUpperCase();

  // Padrão real da descrição do produto: "...{peso}GX{qtd}UN" (ex: 145GX6UN, 5GX150UN,
  // 160GX16UN) — a quantidade de unidades por caixa vem sempre logo após o "X" final,
  // com número de dígitos variável. Aceita "U" sem o "N" por causa de descrições
  // truncadas no banco (ex: "160GX16U"). Tem prioridade sobre a detecção via XML/regex
  // porque a conferência é sempre feita em caixas.
  const suffixMatch = desc.trim().match(/X(\d+)UN?$/);
  if (suffixMatch) {
    const val = parseInt(suffixMatch[1], 10);
    if (val > 0) return val;
  }

  const uCom = detElement && detElement.querySelector('uCom') ? detElement.querySelector('uCom').textContent.toUpperCase() : '';
  const qCom = detElement && detElement.querySelector('qCom') ? parseFloat(detElement.querySelector('qCom').textContent) : 1;
  const qTrib = detElement && detElement.querySelector('qTrib') ? parseFloat(detElement.querySelector('qTrib').textContent) : 1;

  if ((uCom.includes('CX') || uCom.includes('BOX') || uCom.includes('FD')) && qTrib > qCom && qCom > 0) {
    return Math.round(qTrib / qCom);
  }

  const matchRegex = /(?:CX|FD|C\/|BOX|DISP|DISPLAY)\s*(\d+)/i;
  const match = desc.match(matchRegex);
  if (match && match[1]) {
    const val = parseInt(match[1]);
    if (val > 1) return val;
  }
  return 1;
}

// Campanha de uma NF-e da Cacau Show (Páscoa, Natal etc.) vem identificada no
// campo de Informações Complementares (infAdic > infCpl) por um marcador
// "PDI_CLI" (identificador do pedido de campanha vinculado ao franqueado) —
// não existe uma tag própria de campanha no layout padrão da NF-e, por isso a
// extração é por texto livre. Sem o marcador, retorna string vazia (a tela de
// Faturamento NFE mostra "sem campanha identificada" nesse caso).
function extrairCampanhaNfe(texto) {
  if (!texto) return '';
  const match = texto.match(/PDI[_\-\s]?CLI\s*[:\-=]?\s*([A-Za-z0-9\/\.\-]+)/i);
  return match ? match[1].trim() : '';
}

function isClientNfeDuplicate(nNF, targetStore, productsList) {
  const key = `${nNF}_${targetStore}`;
  const existing = importedNfs[key];
  if (!existing) return false;
  
  const p1 = existing.products || [];
  const p2 = productsList || [];
  if (p1.length !== p2.length) return false;
  
  const map1 = {};
  for (const item of p1) {
    const code = (item.code || '').toString().trim();
    const qty = Number(item.nfQty || 0);
    map1[code] = (map1[code] || 0) + qty;
  }
  
  const map2 = {};
  for (const item of p2) {
    const code = (item.code || '').toString().trim();
    const qty = Number(item.nfQty || 0);
    map2[code] = (map2[code] || 0) + qty;
  }
  
  const keys1 = Object.keys(map1);
  for (const key of keys1) {
    if (map1[key] !== map2[key]) return false;
  }
  
  return true;
}

function parseXmlNfe(file, callback) {
  const reader = new FileReader();
  reader.onload = function (e) {
    const xmlText = e.target.result;
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(xmlText, "text/xml");

    const nNF = xmlDoc.querySelector('nNF') ? xmlDoc.querySelector('nNF').textContent.trim() : `NF-${Date.now().toString().slice(-5)}`;
    const dhEmi = xmlDoc.querySelector('dhEmi') ? xmlDoc.querySelector('dhEmi').textContent : (xmlDoc.querySelector('dEmi') ? xmlDoc.querySelector('dEmi').textContent : '');
    const qVol = xmlDoc.querySelector('qVol') ? xmlDoc.querySelector('qVol').textContent : '1';
    const xNomeEmit = xmlDoc.querySelector('emit > xNome') ? xmlDoc.querySelector('emit > xNome').textContent : 'Cacau Show CD';
    const xNomeDest = xmlDoc.querySelector('dest > xNome') ? xmlDoc.querySelector('dest > xNome').textContent : '';
    const cnpjDest = xmlDoc.querySelector('dest > CNPJ') ? xmlDoc.querySelector('dest > CNPJ').textContent : '';

    const storeDetectada = detectStoreFromRazaoSocial(`${xNomeDest} ${cnpjDest}`);
    const targetStore = storeDetectada || currentStore;

    // Duplicatas/parcelas de cobrança da NF-e (grupo <cobr><dup>): cada parcela traz
    // Nº de Ordem (nDup), Vencimento (dVenc) e Valor (vDup) — usado na Auditoria de
    // Boletos para cruzar cada parcela individualmente (parcelamento = várias duplicatas).
    const duplicatas = [];
    xmlDoc.querySelectorAll('cobr > dup').forEach(dup => {
      const nDup = dup.querySelector('nDup') ? dup.querySelector('nDup').textContent.trim() : '';
      const dVencRaw = dup.querySelector('dVenc') ? dup.querySelector('dVenc').textContent.trim() : '';
      const vDupRaw = dup.querySelector('vDup') ? dup.querySelector('vDup').textContent.trim() : '';
      if (!nDup && !dVencRaw && !vDupRaw) return;

      let vencimentoFormatado = '';
      if (dVencRaw) {
        const dVencDate = new Date(dVencRaw + 'T12:00:00');
        vencimentoFormatado = !isNaN(dVencDate.getTime()) ? formatDate(dVencDate) : dVencRaw;
      }

      duplicatas.push({
        nDup: nDup,
        vencimento: vencimentoFormatado,
        valor: parseFloat(vDupRaw) || 0
      });
    });

    const vNFEl = xmlDoc.querySelector('total > ICMSTot > vNF') || xmlDoc.querySelector('vNF');
    const valorTotal = vNFEl ? parseFloat(vNFEl.textContent) : 0;

    let formattedDate = '-';
    if (dhEmi) {
      const d = new Date(dhEmi);
      if (!isNaN(d.getTime())) formattedDate = formatDate(d);
    }

    // Campanha (marcador PDI_CLI): procurado nas Informações Complementares da
    // nota; se ausente lá, cai para o texto cru do XML como plano B (algumas
    // notas trazem o marcador fora de <infCpl>, direto em <infAdProd> de item).
    const infCplEl = xmlDoc.querySelector('infAdic > infCpl');
    const campanha = extrairCampanhaNfe(infCplEl ? infCplEl.textContent : '') || extrairCampanhaNfe(xmlText);

    const info = {
      numero: nNF,
      emissao: formattedDate,
      rawEmissaoDate: dhEmi ? new Date(dhEmi) : new Date(),
      volumes: qVol,
      fornecedor: xNomeEmit,
      destinatario: xNomeDest,
      targetStore: targetStore,
      storeAutoDetectada: !!storeDetectada,
      valorTotal: valorTotal,
      campanha: campanha,
      duplicatas: duplicatas
    };

    if (!storeDetectada) {
      showToast(`NF-e Nº ${nNF}: operação de destino não identificada pelo destinatário/CNPJ. Alocada à Operação Ativa (${getLojaNomePorCodigo(currentStore)}) — confira antes de conferir.`, 'erro');
    }

    const detElements = xmlDoc.querySelectorAll('det');
    const productsList = [];

    detElements.forEach((det, idx) => {
      const cProd = det.querySelector('cProd') ? det.querySelector('cProd').textContent.trim() : `ITEM-${idx + 1}`;
      const cEAN = det.querySelector('cEAN') ? det.querySelector('cEAN').textContent.trim() : '';
      const xProd = det.querySelector('xProd') ? det.querySelector('xProd').textContent.trim() : 'Produto Desconhecido';
      const qCom = det.querySelector('qCom') ? parseFloat(det.querySelector('qCom').textContent) : 0;
      const vProd = det.querySelector('vProd') ? parseFloat(det.querySelector('vProd').textContent) : 0;
      const vUnCom = det.querySelector('vUnCom') ? parseFloat(det.querySelector('vUnCom').textContent) : 0;

      const boxMultiplier = detectBoxMultiplier(det, xProd);
      const totalUnitsFaturadas = Math.round(qCom * boxMultiplier);

      let expDate = null;
      const dVal = det.querySelector('dVal');
      if (dVal && dVal.textContent) expDate = new Date(dVal.textContent + 'T12:00:00');

      const savedQty = localStorage.getItem(`nfcnt_${targetStore}_${nNF}_${cProd}`);
      const savedValidade = localStorage.getItem(`nfval_${targetStore}_${nNF}_${cProd}`);

      let validadeDate = expDate;
      if (savedValidade) validadeDate = new Date(savedValidade);

      let daysRemaining = null;
      if (validadeDate) {
        const diffTime = validadeDate.getTime() - today.getTime();
        daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      }

      // Salvar vínculo do cProd (código de 7 dígitos da NF-e XML) com o produto para o inventário de estoque
      const cod7Digitos = cProd.replace(/\D/g, '').padStart(7, '0').slice(-7) || cProd;
      localStorage.setItem(`nfe_cprod_${cEAN}`, cod7Digitos);
      if (cProd) localStorage.setItem(`nfe_cprod_desc_${xProd.trim().toUpperCase()}`, cod7Digitos);

      productsList.push({
        code: cod7Digitos,
        barras: cEAN !== 'SEM GTIN' ? cEAN : '',
        description: xProd,
        nfQty: qCom,
        valorUnitario: vUnCom,
        valorTotal: vProd,
        boxMultiplier: boxMultiplier,
        totalUnits: totalUnitsFaturadas,
        countedQty: savedQty !== null ? savedQty : '',
        validade: validadeDate,
        daysRemaining: daysRemaining
      });
    });

    const isDuplicate = isClientNfeDuplicate(nNF, targetStore, productsList);

    if (API_ONLINE) {
      fetch(`${API_BASE}/nfs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numero: nNF, info, products: productsList })
      })
      .then(res => {
        if (res.status === 409) {
          guardarNfImportada(nNF + '_' + targetStore, { info, products: productsList });
          localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
          activeNfNumber = nNF + '_' + targetStore;
          if (callback) callback('duplicate');
          else showToast(`A NF-e Nº ${nNF} já consta no sistema e foi carregada na galeria.`, 'info');
          return null;
        }
        if (!res.ok) throw new Error('Erro ao salvar no servidor');
        return res.json();
      })
      .then(data => {
        if (data) {
          guardarNfImportada(nNF + '_' + targetStore, { info, products: productsList });
          localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
          activeNfNumber = nNF + '_' + targetStore;
          if (callback) callback('success');
          else showToast(`NF-e Nº ${nNF} importada com sucesso!`, 'sucesso');
          setTimeout(() => {
            if (window.carregarAuditoriaBoletos) {
              window.carregarAuditoriaBoletos();
            }
          }, 800);
        }
      })
      .catch(err => {
        console.error(err);
        if (callback) callback('error');
        else showToast('Erro ao sincronizar NF-e com o servidor.', 'erro');
      });
    } else {
      guardarNfImportada(nNF + '_' + targetStore, { info, products: productsList });
      localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
      activeNfNumber = nNF + '_' + targetStore;
      if (isDuplicate) {
        if (callback) callback('duplicate');
        else showToast(`A NF-e Nº ${nNF} já foi importada anteriormente e foi recarregada.`, 'info');
        return;
      }
      if (callback) callback('success');
      else showToast(`NF-e Nº ${nNF} importada localmente!`, 'sucesso');
    }
  };
  reader.readAsText(file);
}

function parseExcelNfe(file, callback) {
  const reader = new FileReader();
  reader.onload = function (e) {
    const data = new Uint8Array(e.target.result);
    const workbook = XLSX.read(data, { type: 'array' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1 });

    let headerRowIndex = 0;
    let headers = [];

    for (let r = 0; r < Math.min(5, rawRows.length); r++) {
      const row = rawRows[r];
      if (row && row.some(val => typeof val === 'string' && (val.toLowerCase().includes('cód. produto') || val.toLowerCase().includes('código') || val.toLowerCase().includes('produto')))) {
        headerRowIndex = r;
        headers = row;
        break;
      }
    }

    const colMap = {};
    headers.forEach((h, idx) => {
      if (h) colMap[h.toString().trim()] = idx;
    });

    const getVal = (row, keys) => {
      for (let k of keys) {
        if (colMap[k] !== undefined) return row[colMap[k]];
      }
      return undefined;
    };

    const firstRow = rawRows[headerRowIndex + 1] || [];
    const numNF = getVal(firstRow, ['Nº Nota', 'Nota', 'NF', 'Nº NF']) || `NF-${Math.floor(Math.random() * 900000 + 100000)}`;
    const numNfStr = numNF.toString().trim();

    const info = {
      numero: numNfStr,
      emissao: formattedTodayStr,
      volumes: '1',
      fornecedor: 'Cacau Show CD',
      targetStore: currentStore,
      storeAutoDetectada: false
    };

    const productsList = [];
    for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      if (!row || row.length === 0) continue;

      const code = getVal(row, ['Cód. Produto', 'Código', 'Cod']);
      if (!code) continue;

      const desc = getVal(row, ['Desc. Produto', 'PRODUTO', 'Descrição']) || 'Item Nota';
      const barras = getVal(row, ['Barras', 'EAN']) || '';
      const qtdNota = getVal(row, ['Quantidade', 'QTD', 'Qtd Faturada', 'Qtd']) || 0;
      const codeStr = code.toString().trim();

      const savedQty = localStorage.getItem(`nfcnt_${currentStore}_${numNfStr}_${codeStr}`);
      productsList.push({
        code: codeStr,
        barras: barras ? barras.toString().trim() : '',
        description: desc.toString().trim(),
        nfQty: Number(qtdNota),
        countedQty: savedQty !== null ? savedQty : '',
        validade: null,
        daysRemaining: null
      });
    }

    const isDuplicate = isClientNfeDuplicate(numNfStr, currentStore, productsList);

    if (API_ONLINE) {
      fetch(`${API_BASE}/nfs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numero: numNfStr, info, products: productsList })
      })
      .then(res => {
        if (res.status === 409) {
          guardarNfImportada(numNfStr + '_' + currentStore, { info, products: productsList });
          localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
          activeNfNumber = numNfStr + '_' + currentStore;
          if (callback) callback('duplicate');
          else showToast(`A NF-e Nº ${numNfStr} já consta no sistema e foi carregada na galeria.`, 'info');
          return null;
        }
        if (!res.ok) throw new Error('Erro ao salvar no servidor');
        return res.json();
      })
      .then(data => {
        if (data) {
          guardarNfImportada(numNfStr + '_' + currentStore, { info, products: productsList });
          localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
          activeNfNumber = numNfStr + '_' + currentStore;
          if (callback) callback('success');
          else showToast(`NF-e Nº ${numNfStr} importada com sucesso!`, 'sucesso');
        }
      })
      .catch(err => {
        console.error(err);
        if (callback) callback('error');
        else showToast('Erro ao sincronizar NF-e com o servidor.', 'erro');
      });
    } else {
      guardarNfImportada(numNfStr + '_' + currentStore, { info, products: productsList });
      localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
      activeNfNumber = numNfStr + '_' + currentStore;
      if (isDuplicate) {
        if (callback) callback('duplicate');
        else showToast(`A NF-e Nº ${numNfStr} já foi importada anteriormente e foi recarregada.`, 'info');
        return;
      }
      if (callback) callback('success');
      else showToast(`NF-e Nº ${numNfStr} importada localmente!`, 'sucesso');
    }
  };
  reader.readAsArrayBuffer(file);
}

function backToNfGallery() {
  document.getElementById('nf-work-area').classList.add('hidden');
  renderNfCardsGallery();
}

// Data que conta para arquivar: conclusão, entrada OK ou, com falta, a última contagem.
function dataEntradaNf(nf) {
  return (nf && nf.info && (nf.info.concluidaEm || nf.info.entradaOkEm || nf.info.ultimaContagemEm)) || null;
}

// Notas com entrada dada ficam visíveis na galeria por alguns dias (para revisão rápida
// pela loja) e depois somem do menu principal para não poluir a tela com o tempo —
// mas continuam salvas e consultáveis na tela de "Notas Arquivadas".
const NF_DIAS_ATE_ARQUIVAR = 3;

function isNfArquivada(nf) {
  const concluidaEm = new Date(dataEntradaNf(nf) || NaN).getTime();
  if (isNaN(concluidaEm)) return false;
  const limiteMs = NF_DIAS_ATE_ARQUIVAR * 24 * 60 * 60 * 1000;
  return (Date.now() - concluidaEm) >= limiteMs;
}

function renderNfCardsGallery() {
  const nfKeys = Object.keys(importedNfs).filter(numNF => !isNfArquivada(importedNfs[numNF]));

  document.getElementById('nf-work-area').classList.add('hidden');
  document.getElementById('nf-cards-gallery-section').classList.remove('hidden');

  // Contagem de notas pendentes por loja, para os badges das abas
  const contagemPorLoja = { 'todas': nfKeys.length, '9175': 0, '4304': 0 };
  nfKeys.forEach(numNF => {
    const nf = importedNfs[numNF];
    const loja = (nf && nf.info && nf.info.targetStore) ? nf.info.targetStore : currentStore;
    if (contagemPorLoja[loja] !== undefined) contagemPorLoja[loja]++;
    else contagemPorLoja[loja] = 1;
  });

  if (!nfGalleryStoreFilter) {
    nfGalleryStoreFilter = 'todas';
  }

  // Estiliza e sincroniza as abas de loja (separação física entre equipes)
  document.querySelectorAll('.nf-store-tab').forEach(tab => {
    const store = tab.dataset.store;
    const countEl = tab.querySelector('.nf-store-tab-count');
    if (countEl) countEl.textContent = `(${contagemPorLoja[store] !== undefined ? contagemPorLoja[store] : 0})`;

    if (store === nfGalleryStoreFilter) {
      tab.className = 'nf-store-tab px-4 py-2 rounded-xl text-xs font-bold transition border bg-accent-soft text-ink border-accent shadow-md';
    } else {
      tab.className = 'nf-store-tab px-4 py-2 rounded-xl text-xs font-bold transition border bg-surface-2 text-ink-muted border-subtle hover:bg-surface-hover hover:text-ink-strong';
    }

    if (!tab.dataset.listenerAdded) {
      tab.addEventListener('click', () => {
        nfGalleryStoreFilter = store;
        selectedNfNumbers = []; // Clear selection when switching stores
        updateNfSelectionUI();
        renderNfCardsGallery();
      });
      tab.dataset.listenerAdded = 'true';
    }
  });

  const grid = document.getElementById('nf-cards-grid');
  grid.innerHTML = '';

  const nfKeysDaLoja = nfKeys.filter(numNF => {
    if (nfGalleryStoreFilter === 'todas') return true;
    const storeOfNf = (importedNfs[numNF] && importedNfs[numNF].info && importedNfs[numNF].info.targetStore) ? importedNfs[numNF].info.targetStore : currentStore;
    return storeOfNf === nfGalleryStoreFilter;
  });

  if (nfKeysDaLoja.length === 0) {
    const msgLoja = nfGalleryStoreFilter === 'todas' ? 'qualquer operação' : getLojaNomePorCodigo(nfGalleryStoreFilter);
    grid.innerHTML = `
      <div class="col-span-full py-12 text-center text-ink-muted text-sm glass-card rounded-2xl border border-subtle">
        <svg class="ico-svg text-4xl mb-3 block text-ink-strong" aria-hidden="true"><use href="#ico-boxes-packing"></use></svg>
        Nenhuma Nota Fiscal pendente para ${msgLoja}.
      </div>
    `;
    updateNfSelectionUI();
    return;
  }

  nfKeysDaLoja.forEach(numNF => {
    const nfData = importedNfs[numNF];
    const totalItens = nfData.products ? nfData.products.length : 0;
    let conferidosCount = 0;
    let faltasCount = 0;

    if (nfData.products) {
      nfData.products.forEach(p => {
        if (p.countedQty !== '') conferidosCount++;
        const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
        if (counted < p.nfQty) faltasCount += (p.nfQty - counted);
      });
    }

    let statusText = 'Pendente';
    let cardBgClass = 'border-subtle bg-surface-2';
    let statusBadgeClass = 'bg-surface-1 text-ink-muted border-subtle';

    if (conferidosCount === totalItens && totalItens > 0 && faltasCount === 0) {
      statusText = 'Entrada OK no sistema Cacau Show';
      cardBgClass = 'border-success bg-success-soft';
      statusBadgeClass = 'bg-success-soft text-ink font-extrabold shadow-md';
    } else if (faltasCount > 0 && conferidosCount > 0) {
      statusText = `Pendência (${faltasCount} faltas)`;
      cardBgClass = 'border-warning bg-warning-soft';
      statusBadgeClass = 'bg-warning-soft text-ink font-extrabold shadow-md animate-pulse';
    }

    const lojaCodigo = (nfData.info && nfData.info.targetStore) ? nfData.info.targetStore : currentStore;
    const lojaNome = getLojaNomePorCodigo(lojaCodigo);
    const lojaAutoDetectada = (nfData.info && nfData.info.storeAutoDetectada !== false);

    const lojaAlertaHtml = lojaAutoDetectada ? '' : `
      <div class="mb-4">
        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold bg-warning-soft text-warning border border-warning animate-pulse" title="Operação não identificada na NF-e — confira antes de conferir">
          <svg class="ico-svg" aria-hidden="true"><use href="#ico-triangle-exclamation"></use></svg> ${lojaNome} (${lojaCodigo}) — não confirmada
        </span>
      </div>
    `;

    const isSelected = selectedNfNumbers.includes(numNF);
    if (isSelected) {
      cardBgClass = 'border-strong bg-surface-1 ring-2 ring-accent scale-[1.01]';
    }

    const selectCheckHtml = isSelected
      ? `<span class="absolute top-4 right-4 text-success text-lg"><svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-check"></use></svg></span>`
      : `<span class="absolute top-4 right-4 text-accent opacity-30 text-lg hover:opacity-80"><svg class="ico-svg" aria-hidden="true"><use href="#ico-circle"></use></svg></span>`;

    const card = document.createElement('div');
    card.className = `glass-card p-5 rounded-2xl border hover:scale-[1.02] transform transition-all cursor-pointer shadow-lg relative overflow-hidden ${cardBgClass}`;
    card.innerHTML = `
      ${selectCheckHtml}
      <div class="flex justify-between items-start mb-3">
        <span class="px-2.5 py-1 rounded-full text-xs font-bold ${statusBadgeClass}">${statusText}</span>
        <span class="text-xs text-ink-muted font-mono font-bold mr-6"><svg class="ico-svg" aria-hidden="true"><use href="#ico-box-archive"></use></svg> ${nfData.info ? nfData.info.volumes : 1} CX</span>
      </div>
      <div class="${lojaAutoDetectada ? 'mb-3' : 'mb-2'}">
        <div class="text-xs text-ink-muted font-bold ">Nota Fiscal <span class="text-ink-strong text-sm font-mono font-black normal-case">Nº ${nfData.info ? nfData.info.numero : numNF}</span></div>
        <div class="mt-1">
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold bg-surface-1 text-ink-muted border border-subtle">
            <svg class="ico-svg text-accent" aria-hidden="true"><use href="#ico-store"></use></svg> ${lojaNome} (${lojaCodigo})
          </span>
        </div>
      </div>
      ${lojaAlertaHtml}
      <button type="button" class="btn-iniciar-direto mt-4 w-full py-2 bg-accent-soft hover:bg-surface-hover text-ink font-bold rounded-xl text-xs text-center transition">
        <svg class="ico-svg mr-1" aria-hidden="true"><use href="#ico-camera"></use></svg> Iniciar Conferência (Câmera Direct)
      </button>
    `;

    card.addEventListener('click', (e) => {
      // Toggle selection unless start button clicked
      if (e.target.closest('.btn-iniciar-direto')) return;
      toggleNfSelection(numNF);
    });

    const directBtn = card.querySelector('.btn-iniciar-direto');
    if (directBtn) {
      directBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openNfConferenceDirectScanner(numNF);
      });
    }

    grid.appendChild(card);
  });

  updateNfSelectionUI();
}

// Abre a tela de consulta de NF-es arquivadas (concluídas há mais de
// NF_DIAS_ATE_ARQUIVAR dias) — mantidas apenas para consulta histórica por
// data, número da nota e loja, sem aparecer na galeria principal.
function abrirModalNfArquivadas() {
  const modal = document.getElementById('modal-nf-arquivadas');
  if (!modal) return;
  const busca = document.getElementById('nf-arquivadas-busca');
  if (busca) busca.value = '';
  renderNfArquivadasList('');
  modal.classList.remove('hidden');
}

function renderNfArquivadasList(filtro) {
  const lista = document.getElementById('nf-arquivadas-lista');
  if (!lista) return;

  const termo = (filtro || '').trim().toLowerCase();
  const arquivadas = Object.keys(importedNfs)
    .map(numNF => ({ numNF, nf: importedNfs[numNF] }))
    .filter(item => isNfArquivada(item.nf))
    .filter(item => {
      if (!termo) return true;
      const numero = String((item.nf.info && item.nf.info.numero) || item.numNF).toLowerCase();
      const lojaCodigo = (item.nf.info && item.nf.info.targetStore) ? item.nf.info.targetStore : '';
      const lojaNome = getLojaNomePorCodigo(lojaCodigo).toLowerCase();
      return numero.includes(termo) || lojaNome.includes(termo);
    })
    .sort((a, b) => new Date(dataEntradaNf(b.nf)) - new Date(dataEntradaNf(a.nf)));

  if (arquivadas.length === 0) {
    lista.innerHTML = `
      <div class="col-span-full py-10 text-center text-ink-muted text-sm">
        <svg class="ico-svg text-3xl mb-2 block text-ink-strong" aria-hidden="true"><use href="#ico-box-archive"></use></svg>
        Nenhuma Nota Fiscal arquivada${termo ? ' para esta busca' : ''}.
      </div>
    `;
    return;
  }

  lista.innerHTML = arquivadas.map(({ numNF, nf }) => {
    const numero = (nf.info && nf.info.numero) ? nf.info.numero : numNF;
    const lojaCodigo = (nf.info && nf.info.targetStore) ? nf.info.targetStore : '';
    const lojaNome = getLojaNomePorCodigo(lojaCodigo);
    const dataConclusao = new Date(dataEntradaNf(nf)).toLocaleDateString('pt-BR');
    const faltas = (nf.products || []).reduce((s, p) => s + Math.max(0, (Number(p.nfQty) || 0) - (Number(p.countedQty) || 0)), 0);
    return `
      <div class="flex items-center justify-between gap-3 px-4 py-3 rounded-xl bg-surface-2 border border-subtle text-xs">
        <span class="text-ink-muted font-mono">${dataConclusao}</span>
        <span class="text-ink-strong font-mono font-bold flex-1 text-center">NF Nº ${numero}${faltas ? ` · ${faltas} falta${faltas === 1 ? '' : 's'}` : ''}</span>
        <span class="text-ink-muted"><svg class="ico-svg mr-1" aria-hidden="true"><use href="#ico-store"></use></svg>${lojaNome}</span>
      </div>
    `;
  }).join('');
}

function nomeLoja(codigo) {
  if (codigo === "9175") return "🟣 Marambaia (9175)";
  if (codigo === "4304") return "🔵 Icoaraci (4304)";
  return `Loja ${codigo}`;
}

// Loja de uma NF-e importada; cai em currentStore quando o XML não trouxe a loja.
function lojaDaNf(numNF) {
  const nf = importedNfs[numNF];
  return (nf && nf.info && nf.info.targetStore) ? nf.info.targetStore : currentStore;
}

function toggleNfSelection(numNF) {
  const index = selectedNfNumbers.indexOf(numNF);
  if (index > -1) {
    selectedNfNumbers.splice(index, 1);
  } else {
    // As lojas são fisicamente separadas, com equipes diferentes: uma conferência
    // em lote misturando lojas não corresponde a nenhuma carga real.
    const lojaSelecao = selectedNfNumbers.length > 0 ? lojaDaNf(selectedNfNumbers[0]) : null;
    if (lojaSelecao && lojaDaNf(numNF) !== lojaSelecao) {
      showToast(`Só é possível conferir em lote notas da mesma operação (${nomeLoja(lojaSelecao)}).`, "erro");
      return;
    }
    selectedNfNumbers.push(numNF);
  }
  updateNfSelectionUI();

  // Re-render gallery cards to show selected checkmarks
  const nfKeys = Object.keys(importedNfs).filter(numNF => !isNfArquivada(importedNfs[numNF]));
  const grid = document.getElementById('nf-cards-grid');
  const cards = grid.children;

  const nfKeysDaLoja = nfKeys.filter(n => {
    if (nfGalleryStoreFilter === 'todas') return true;
    return lojaDaNf(n) === nfGalleryStoreFilter;
  });

  nfKeysDaLoja.forEach((nKey, idx) => {
    const cardEl = cards[idx];
    if (!cardEl) return;
    const isSelected = selectedNfNumbers.includes(nKey);
    const checkIcon = cardEl.querySelector('.absolute.top-4.right-4');
    if (checkIcon) {
      if (isSelected) {
        checkIcon.className = "absolute top-4 right-4 text-success text-lg";
        checkIcon.innerHTML = `<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-check"></use></svg>`;
        cardEl.className = cardEl.className.replace(/border-subtle bg-surface-2|border-success bg-success-soft|border-warning bg-warning-soft/g, 'border-strong bg-surface-1 ring-2 ring-accent scale-[1.01]');
      } else {
        checkIcon.className = "absolute top-4 right-4 text-accent opacity-30 text-lg hover:opacity-80";
        checkIcon.innerHTML = `<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle"></use></svg>`;
        // Restore class based on status
        const nfData = importedNfs[nKey];
        const total = nfData.products ? nfData.products.length : 0;
        let conf = 0, faltas = 0;
        if (nfData.products) {
          nfData.products.forEach(p => {
            if (p.countedQty !== '') conf++;
            const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
            if (counted < p.nfQty) faltas += (p.nfQty - counted);
          });
        }
        let restoreClass = 'border-subtle bg-surface-2';
        if (conf === total && total > 0 && faltas === 0) restoreClass = 'border-success bg-success-soft';
        else if (faltas > 0 && conf > 0) restoreClass = 'border-warning bg-warning-soft';
        
        cardEl.className = `glass-card p-5 rounded-2xl border hover:scale-[1.02] transform transition-all cursor-pointer shadow-lg relative overflow-hidden ${restoreClass}`;
      }
    }
  });
}

function updateNfSelectionUI() {
  const bar = document.getElementById('nf-selection-action-bar');
  const countEl = document.getElementById('nf-selected-count');
  if (!bar || !countEl) return;

  const storeEl = document.getElementById('nf-selected-store');

  if (selectedNfNumbers.length > 0) {
    countEl.textContent = selectedNfNumbers.length;
    if (storeEl) storeEl.textContent = ` — ${nomeLoja(lojaDaNf(selectedNfNumbers[0]))}`;
    bar.classList.remove('hidden');
  } else {
    if (storeEl) storeEl.textContent = '';
    bar.classList.add('hidden');
  }
}

function openNfConferenceDirectScanner(numNF) {
  activeNfNumbers = Array.isArray(numNF) ? numNF : [numNF];
  activeNfNumber = activeNfNumbers[0];
  document.getElementById('nf-cards-gallery-section').classList.add('hidden');
  document.getElementById('nf-work-area').classList.remove('hidden');
  renderNfDashboard();

  // Notificar Bruno e Isabella (Push + Email) sobre início da conferência de cada uma
  activeNfNumbers.forEach(n => notificarGestaoConferencia('inicio', n));

  // Rede de segurança
  activeNfNumbers.forEach(n => {
    if (importedNfs[n]) {
      verificarPopupConclusaoNf(importedNfs[n], n);
    }
  });

  const scannerContainer = document.getElementById('nf-scanner-container');
  if (scannerContainer && scannerContainer.classList.contains('hidden')) {
    toggleNfScanner();
  }
}

function notificarGestaoConferencia(tipo, numNF) {
  if (!numNF || !importedNfs[numNF]) return;
  const nfData = importedNfs[numNF];
  const lojaNome = getLojaNomePorCodigo(nfData.info.targetStore || currentStore);
  const operador = currentUser ? currentUser.nome : 'Colaboradora';

  let totalItens = nfData.products ? nfData.products.length : 0;
  let conferidosCount = 0;
  let faltasCount = 0;

  if (nfData.products) {
    nfData.products.forEach(p => {
      if (p.countedQty !== '') conferidosCount++;
      const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
      if (counted < p.nfQty) faltasCount += (p.nfQty - counted);
    });
  }

  let assunto = '';
  let mensagem = '';

  if (tipo === 'inicio') {
    assunto = `🚀 Início de Conferência de NF-e - Operação ${lojaNome}`;
    mensagem = `A colaboradora ${operador} iniciou a conferência física da NF Nº ${nfData.info.numero} (${nfData.info.fornecedor}) na Operação ${lojaNome}. Total de itens: ${totalItens}.`;
  } else if (tipo === 'conclusao') {
    const status = (conferidosCount === totalItens && totalItens > 0 && faltasCount === 0) ? '100% OK' : `Pendência (${faltasCount} faltas)`;
    assunto = `📋 Conferência de NF-e Finalizada (${status}) - Operação ${lojaNome}`;
    mensagem = `A conferência da NF Nº ${nfData.info.numero} na Operação ${lojaNome} foi concluída por ${operador}.\nStatus: ${status}.\nItens Conferidos: ${conferidosCount}/${totalItens}.`;
  }

  const destinatarios = getDestinatariosNotificacao('conferencia_nfe');
  if (destinatarios.length > 0) {
    const canal = getNotificationChannel('nfe', 'owner');
    sendNotification(destinatarios, assunto, mensagem, canal);
  }
}

function getLojaNomePorCodigo(codigo) {
  if (codigo === '9175') return 'Marambaia';
  if (codigo === '4304') return 'Icoaraci';
  return codigo || 'Marambaia';
}

function notificarWhatsappGestao() {
  let storeCode = currentStore;
  if (activeNfNumbers.length > 0 && importedNfs[activeNfNumbers[0]]) {
    storeCode = importedNfs[activeNfNumbers[0]].info.targetStore || currentStore;
  }
  const storeName = getLojaNomePorCodigo(storeCode);
  const linkGrupo = WHATSAPP_GRUPOS[storeName];

  if (!linkGrupo) {
    showToast(`Nenhum grupo de WhatsApp configurado para a Operação ${storeName}.`, 'erro');
    return;
  }

  let textoMsg = `*Aviso de Conferência de NF-e - Operação ${storeName}*\n`;
  if (activeNfNumbers.length > 0) {
    textoMsg += `Notas Fiscais: ${activeNfNumbers.map(n => n.split('_')[0]).join(', ')}\n`;
    textoMsg += `Operador: ${currentUser ? currentUser.nome : 'Colaboradora'}\n\n`;

    let pendentes = [];
    let divergencias = [];

    activeNfNumbers.forEach(numNF => {
      const nfData = importedNfs[numNF];
      if (nfData && nfData.products) {
        nfData.products.forEach(p => {
          if (p.countedQty === '') {
            pendentes.push({ p, nf: numNF.split('_')[0] });
          } else {
            const counted = Number(p.countedQty);
            if (counted !== p.nfQty) {
              divergencias.push({
                p: p,
                nf: numNF.split('_')[0],
                diferenca: counted - p.nfQty
              });
            }
          }
        });
      }
    });

    if (pendentes.length === 0 && divergencias.length === 0) {
      textoMsg += `*Status:* Conferência concluída 100% CONFORME (sem divergências ou pendências).\n`;
    } else {
      textoMsg += `*Status:* Conferência finalizada com pendências/divergências:\n`;
      if (pendentes.length > 0) {
        textoMsg += `\n*Itens não conferidos (Pendentes) (${pendentes.length}):*\n`;
        pendentes.forEach(item => {
          textoMsg += `- NF ${item.nf} | Cód ${item.p.code}: ${item.p.description} (Qtd Esperada: ${item.p.nfQty})\n`;
        });
      }
      if (divergencias.length > 0) {
        textoMsg += `\n*Divergências encontradas (${divergencias.length}):*\n`;
        divergencias.forEach(div => {
          const sinal = div.diferenca > 0 ? '+' : '';
          const tipo = div.diferenca > 0 ? 'Sobra' : 'Falta';
          textoMsg += `- NF ${div.nf} | Cód ${div.p.code}: ${div.p.description} (${tipo}: ${sinal}${div.diferenca} un | Esp: ${div.p.nfQty}, Cont: ${div.p.countedQty})\n`;
        });
      }
    }
  } else {
    textoMsg += `Conferências em andamento na operação.\n`;
  }

  const urlWhatsapp = `${linkGrupo}?text=${encodeURIComponent(textoMsg)}`;
  window.open(urlWhatsapp, '_blank');
}

function renderNfDashboard() {
  if (activeNfNumbers.length === 0) return;
  const shortNfs = activeNfNumbers.map(n => n.split('_')[0]);
  document.getElementById('nf-numero').textContent = shortNfs.join(', ');
  updateNfStats();
  renderNfTable();
}

function updateNfStats() {
  let faltasCount = 0;
  let sobrasCount = 0;
  let totalItens = 0;
  let conformesCount = 0;
  let pendentesCount = 0;

  activeNfNumbers.forEach(numNF => {
    const currentNf = importedNfs[numNF];
    if (currentNf && currentNf.products) {
      currentNf.products.forEach(p => {
        totalItens++;
        const counted = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? null : Number(p.countedQty);
        
        if (counted === null) {
          pendentesCount++;
          faltasCount += p.nfQty;
        } else if (counted === p.nfQty) {
          conformesCount++;
        } else if (counted < p.nfQty) {
          if (counted === 0) pendentesCount++;
          faltasCount += (p.nfQty - counted);
        } else {
          sobrasCount += (counted - p.nfQty);
        }
      });
    }
  });

  const percentConcluido = totalItens > 0 ? Math.round((conformesCount / totalItens) * 100) : 0;

  const elTotal = document.getElementById('nf-stat-total-items');
  if (elTotal) elTotal.textContent = totalItens;

  const elConformes = document.getElementById('nf-stat-conformes');
  if (elConformes) elConformes.textContent = conformesCount;

  const elPendentes = document.getElementById('nf-stat-pendentes');
  if (elPendentes) elPendentes.textContent = pendentesCount;

  const elDivergentes = document.getElementById('nf-stat-divergentes');
  if (elDivergentes) elDivergentes.textContent = (faltasCount + sobrasCount) > 0 ? `${faltasCount + sobrasCount}` : '0';

  const elFaltas = document.getElementById('nf-faltas-count');
  if (elFaltas) elFaltas.textContent = faltasCount;

  const elProgressBadge = document.getElementById('nf-progress-badge');
  if (elProgressBadge) elProgressBadge.textContent = `${percentConcluido}% Concluído`;

  const elProgressBarFill = document.getElementById('nf-progress-bar-fill');
  if (elProgressBarFill) elProgressBarFill.style.width = `${percentConcluido}%`;

  const elConferidos = document.getElementById('nf-mobile-conferidos');
  if (elConferidos) elConferidos.textContent = `${conformesCount}/${totalItens}`;
  const elFaltasMobile = document.getElementById('nf-mobile-faltas');
  if (elFaltasMobile) elFaltasMobile.textContent = faltasCount;
}

function toggleNfScanner() {
  const container = document.getElementById('nf-scanner-container');
  const btnText = document.getElementById('nf-scanner-btn-text');
  if (container.classList.contains('hidden')) {
    container.classList.remove('hidden');
    if (btnText) btnText.textContent = "Desativar Câmera";
    startNfScanner();
  } else {
    container.classList.add('hidden');
    if (btnText) btnText.textContent = "Ativar Câmera NF";
    stopNfScanner();
  }
}

function startNfScanner(selectedCameraId = null) {
  if (typeof Html5Qrcode === 'undefined') {
    showToast("Biblioteca de QR Code não carregada.", "erro");
    resetNfScannerUI();
    return;
  }

  // 1. Check secure context
  if (!window.isSecureContext) {
    showToast("Erro: Acesso à câmera requer conexão segura (HTTPS).", "erro");
    showModal("O acesso à câmera é bloqueado pelo navegador em conexões não seguras (HTTP). Por favor, acesse o sistema usando HTTPS ou pelo localhost.", {
      icon: "⚠️",
      title: "Conexão Não Segura",
      btnText: "Entendi"
    });
    resetNfScannerUI();
    return;
  }

  if (html5QrCodeNf === null) {
    html5QrCodeNf = new Html5Qrcode("nf-reader");
  }

  const config = { fps: 15, qrbox: { width: 300, height: 180 } };

  const isPermissionError = (err) => {
    if (!err) return false;
    const str = String(err.name || err.message || err).toLowerCase();
    return str.includes("notallowederror") || str.includes("permission") || str.includes("dismissed") || str.includes("denied");
  };

  // If a specific camera ID was selected or passed, use it directly
  if (selectedCameraId) {
    html5QrCodeNf.start({ deviceId: { exact: selectedCameraId } }, config, onNfScanSuccess, () => { })
      .then(() => {
        // Scanner started successfully
      })
      .catch(err => {
        console.error("Erro ao iniciar com camera ID:", err);
        if (isPermissionError(err)) {
          showToast("Permissão de câmera negada ou cancelada. Habilite o acesso no navegador.", "erro");
          resetNfScannerUI();
          return;
        }
        showToast("Erro ao abrir a câmera selecionada. Tentando outra...", "erro");
        fallbackToCameraList();
      });
    return;
  }

  // Otherwise, start with environment camera (rear camera)
  html5QrCodeNf.start({ facingMode: "environment" }, config, onNfScanSuccess, () => { })
    .then(() => {
      setupCameraDropdown();
    })
    .catch(err => {
      console.warn("Erro ao iniciar facingMode environment. Tentando listar câmeras...", err);
      if (isPermissionError(err)) {
        showToast("Permissão de câmera negada ou cancelada. Habilite o acesso no navegador.", "erro");
        resetNfScannerUI();
        return;
      }
      fallbackToCameraList();
    });

  function fallbackToCameraList() {
    Html5Qrcode.getCameras()
      .then(cameras => {
        if (!cameras || cameras.length === 0) {
          showToast("Nenhuma câmera encontrada no aparelho.", "erro");
          resetNfScannerUI();
          return;
        }

        // Try to find a back camera
        let backCamera = cameras.find(c => {
          const lbl = c.label.toLowerCase();
          return lbl.includes("back") || lbl.includes("traseira") || lbl.includes("rear") || lbl.includes("ambiente") || lbl.includes("environment");
        });

        // Use back camera if found, otherwise use first camera
        const targetCam = backCamera || cameras[cameras.length - 1] || cameras[0];

        html5QrCodeNf.start({ deviceId: { exact: targetCam.id } }, config, onNfScanSuccess, () => { })
          .then(() => {
            setupCameraDropdown(cameras, targetCam.id);
          })
          .catch(e => {
            console.error("Falha total ao iniciar câmera:", e);
            showToast("Não foi possível acessar a câmera. Verifique as permissões.", "erro");
            resetNfScannerUI();
          });
      })
      .catch(e => {
        console.error("Erro ao listar câmeras:", e);
        if (isPermissionError(e)) {
          showToast("Permissão de câmera negada ou cancelada. Habilite o acesso no navegador.", "erro");
        } else {
          showToast("Permissão negada ou erro ao acessar câmera.", "erro");
        }
        resetNfScannerUI();
      });
  }

  function setupCameraDropdown(providedCameras = null, activeId = null) {
    const selectContainer = document.getElementById('nf-camera-select-container');
    const selectEl = document.getElementById('nf-camera-select');
    if (!selectContainer || !selectEl) return;

    const populate = (cameras) => {
      if (cameras.length <= 1) {
        selectContainer.classList.add('hidden');
        return;
      }

      selectEl.innerHTML = '';
      cameras.forEach(cam => {
        const opt = document.createElement('option');
        opt.value = cam.id;
        opt.textContent = cam.label || `Câmera ${cam.id.substring(0, 8)}`;
        if (activeId && cam.id === activeId) {
          opt.selected = true;
        }
        selectEl.appendChild(opt);
      });

      selectContainer.classList.remove('hidden');

      // Add change event listener if not already added
      if (!selectEl.dataset.listenerAdded) {
        selectEl.addEventListener('change', (e) => {
          const newCamId = e.target.value;
          if (html5QrCodeNf && html5QrCodeNf.isScanning) {
            html5QrCodeNf.stop()
              .then(() => {
                startNfScanner(newCamId);
              })
              .catch(err => {
                console.error("Erro ao parar para trocar câmera:", err);
                startNfScanner(newCamId);
              });
          } else {
            startNfScanner(newCamId);
          }
        });
        selectEl.dataset.listenerAdded = "true";
      }
    };

    if (providedCameras) {
      populate(providedCameras);
    } else {
      Html5Qrcode.getCameras()
        .then(cameras => {
          populate(cameras);
        })
        .catch(err => console.warn("Erro ao carregar câmeras para dropdown:", err));
    }
  }
}

function resetNfScannerUI() {
  const container = document.getElementById('nf-scanner-container');
  const selectContainer = document.getElementById('nf-camera-select-container');
  const btnText = document.getElementById('nf-scanner-btn-text');

  if (container) container.classList.add('hidden');
  if (selectContainer) selectContainer.classList.add('hidden');
  if (btnText) btnText.textContent = "Ativar Câmera NF";
}

function stopNfScanner() {
  const selectContainer = document.getElementById('nf-camera-select-container');
  if (selectContainer) selectContainer.classList.add('hidden');
  if (html5QrCodeNf && html5QrCodeNf.isScanning) {
    html5QrCodeNf.stop().catch(err => console.error(err));
  }
}

function onNfScanSuccess(decodedText) {
  try {
    if (!decodedText) return;
    const cleanCode = String(decodedText).trim();
    if (!cleanCode) return;

    let p = null;
    let matchedNfNumber = null;

    // --- Etapa 1: Buscar nas NF-es ativas ---
    for (const numNF of activeNfNumbers) {
      const currentNf = importedNfs[numNF];
      if (currentNf && Array.isArray(currentNf.products)) {
        const resultado = resolverLinhaBipada(currentNf.products, cleanCode);
        const tempP = resultado.produto;
        if (tempP) {
          // Priorizar item pendente
          const currentQty = (tempP.countedQty === '' || tempP.countedQty === undefined || tempP.countedQty === null) ? 0 : Number(tempP.countedQty);
          if (currentQty < (tempP.nfQty || 0)) {
            p = tempP;
            matchedNfNumber = numNF;
            break;
          } else if (!p) {
            p = tempP;
            matchedNfNumber = numNF;
          }
        }
      }
    }

    // --- Etapa 2: Buscar em outras NF-es importadas (carga misturada) ---
    if (!p && importedNfs && typeof importedNfs === 'object') {
      for (const numNF of Object.keys(importedNfs)) {
        if (!activeNfNumbers.includes(numNF)) {
          const currentNf = importedNfs[numNF];
          if (currentNf && Array.isArray(currentNf.products)) {
            const { produto, metodo } = resolverLinhaBipada(currentNf.products, cleanCode);
            if (produto) {
              p = produto;
              matchedNfNumber = numNF;
              activeNfNumbers = [numNF];
              activeNfNumber = numNF;
              renderNfDashboard();
              const metodoInfo = metodo !== 'CodBarra' ? ` (via ${metodo})` : '';
              showToast(`⚡ Carga Misturada: NF Nº ${numNF.split('_')[0]}${metodoInfo}`, "info");
              break;
            }
          }
        }
      }
    }

    if (p && matchedNfNumber) {
      if (navigator.vibrate) navigator.vibrate(150);
      playBeep('success');
      const currentQty = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? 0 : Number(p.countedQty);
      const newQty = currentQty + 1;
      const linha = importedNfs[matchedNfNumber].products.indexOf(p);
      saveNfQuantity(linha, newQty.toString(), matchedNfNumber);

      flashScanner("nf-scanner-container");
      ultimoBipeNf = { idx: linha, nfNum: matchedNfNumber };
      const nomeProduto = p.description || 'Produto';
      
      nfBipesRecentes.unshift({ nome: nomeProduto, qtd: newQty, idx: linha, nfNum: matchedNfNumber });
      nfBipesRecentes = nfBipesRecentes.slice(0, BIPE_RECENTES_MAX);
      renderBipeFeedback("nf", { nome: nomeProduto, ean: p.barras || '', qtd: newQty, code: linha, nfNum: matchedNfNumber });

      // Rolar suavemente até o produto bipado e piscar em destaque visual (Desktop, Kiosk e Mobile)
      setTimeout(() => {
        try {
          const targets = [
            document.getElementById(`nf-card-${matchedNfNumber}-${linha}`),
            document.getElementById(`nf-row-${matchedNfNumber}-${linha}`)
          ].filter(Boolean);

          targets.forEach(el => {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.remove('row-bipado-active');
            void el.offsetWidth; // Forçar reflow
            el.classList.add('row-bipado-active');
            setTimeout(() => el.classList.remove('row-bipado-active'), 1500);
          });

          const rowInput = document.querySelector(`input.nf-qty-input[data-idx="${linha}"][data-nf="${matchedNfNumber}"]`);
          if (rowInput && document.documentElement.dataset.density !== "compact") {
            rowInput.focus();
            rowInput.select();
          }
        } catch (e) {}
      }, 100);
    } else {
      if (navigator.vibrate) navigator.vibrate([100, 50, 100]);
      playBeep('error');
      const nomeCSVNf = codBarraParaDesc[cleanCode] || codProdParaDesc[cleanCode] || null;
      const msgErroNf = nomeCSVNf
        ? `"${nomeCSVNf}" não está nas NF-es importadas. Tente o CodProduto da etiqueta da caixa.`
        : `Código não localizado nas NF-es: ${cleanCode}. Tente bipar o CodProduto da etiqueta da caixa.`;
      showToast(msgErroNf, 'erro');
    }
  } catch (err) {
    console.error("[onNfScanSuccess] Erro ao processar bipagem de NF-e:", err);
    showToast("Erro ao processar leitura do código. Tente bipar novamente.", "erro");
  }
}

function montarMensagemConclusaoNfe(currentNf) {
  const numero = currentNf.info.numero;
  const itensComFalta = [];
  currentNf.products.forEach(p => {
    const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
    if (counted < p.nfQty) {
      itensComFalta.push(`${p.description} (faltou ${p.nfQty - counted})`);
    }
  });

  if (itensComFalta.length === 0) {
    return `✅ Conferência da NF-e Nº ${numero} concluída — sem divergências.`;
  }

  const LIMITE_ITENS = 3;
  let listaResumo = itensComFalta.slice(0, LIMITE_ITENS).join('; ');
  if (itensComFalta.length > LIMITE_ITENS) {
    listaResumo += `; e mais ${itensComFalta.length - LIMITE_ITENS} item(ns)`;
  }

  return `⚠️ Conferência da NF-e Nº ${numero} concluída com divergências:\n${listaResumo}`;
}

function abrirPopupConclusaoNfe(currentNf, numNF) {
  abrirPopupConclusaoNfeMulti([numNF]);
}

function abrirPopupConclusaoNfeMulti(numNFs) {
  const modal = document.getElementById('modal-nf-conclusao');
  const statusTexto = document.getElementById('nf-conclusao-status-texto');
  const textarea = document.getElementById('nf-conclusao-texto');
  const btnCopiar = document.getElementById('btn-nf-conclusao-copiar');
  const btnWhatsapp = document.getElementById('btn-nf-conclusao-whatsapp');
  const btnEnviado = document.getElementById('btn-nf-conclusao-enviado');
  if (!modal) return;

  let temDivergencia = false;
  let storeName = 'Marambaia';

  numNFs.forEach(n => {
    const nf = importedNfs[n];
    if (nf) {
      storeName = getLojaNomePorCodigo(nf.info.targetStore || currentStore);
      if (nf.products) {
        nf.products.forEach(p => {
          const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
          if (counted < p.nfQty) temDivergencia = true;
        });
      }
    }
  });

  statusTexto.textContent = temDivergencia ? 'Conferência concluída com divergências' : 'Conferência concluída';

  let textoMsg = `*Aviso de Conferência de NF-e - Operação ${storeName}*\n`;
  textoMsg += `Operador: ${currentUser ? currentUser.nome : 'Colaboradora'}\n`;
  textoMsg += `Notas Fiscais: ${numNFs.map(n => n.split('_')[0]).join(', ')}\n\n`;

  let pendentes = [];
  let divergencias = [];

  numNFs.forEach(n => {
    const nf = importedNfs[n];
    if (nf && nf.products) {
      nf.products.forEach(p => {
        const counted = p.countedQty === '' ? 0 : Number(p.countedQty);
        if (p.countedQty === '') {
          pendentes.push({ p, nf: n.split('_')[0] });
        } else if (counted !== p.nfQty) {
          divergencias.push({
            p: p,
            nf: n.split('_')[0],
            diferenca: counted - p.nfQty
          });
        }
      });
    }
  });

  if (pendentes.length === 0 && divergencias.length === 0) {
    textoMsg += `*Status:* Conferência concluída 100% CONFORME (sem divergências ou pendências).\n`;
  } else {
    textoMsg += `*Status:* Conferência finalizada com pendências/divergências:\n`;
    if (pendentes.length > 0) {
      textoMsg += `\n*Itens não conferidos (Pendentes) (${pendentes.length}):*\n`;
      pendentes.slice(0, 10).forEach(item => {
        textoMsg += `- NF ${item.nf} | Cód ${item.p.code}: ${item.p.description} (Qtd Esperada: ${item.p.nfQty})\n`;
      });
      if (pendentes.length > 10) {
        textoMsg += `- ... e mais ${pendentes.length - 10} itens pendentes.\n`;
      }
    }
    if (divergencias.length > 0) {
      textoMsg += `\n*Divergências encontradas (${divergencias.length}):*\n`;
      divergencias.slice(0, 10).forEach(div => {
        const sinal = div.diferenca > 0 ? '+' : '';
        const tipo = div.diferenca > 0 ? 'Sobra' : 'Falta';
        textoMsg += `- NF ${div.nf} | Cód ${div.p.code}: ${div.p.description} (${tipo}: ${sinal}${div.diferenca} un | Esp: ${div.p.nfQty}, Cont: ${div.p.countedQty})\n`;
      });
      if (divergencias.length > 10) {
        textoMsg += `- ... e mais ${divergencias.length - 10} divergências.\n`;
      }
    }
  }

  textarea.value = textoMsg;

  const linkGrupo = WHATSAPP_GRUPOS[storeName];
  btnWhatsapp.href = linkGrupo ? `${linkGrupo}?text=${encodeURIComponent(textoMsg)}` : `https://wa.me/?text=${encodeURIComponent(textoMsg)}`;

  btnCopiar.onclick = async () => {
    try {
      await navigator.clipboard.writeText(textarea.value);
      showToast('Mensagem copiada!', 'sucesso');
    } catch (_e) {
      textarea.select();
      document.execCommand('copy');
    }
  };

  btnEnviado.onclick = () => {
    numNFs.forEach(n => {
      const nf = importedNfs[n];
      if (nf) {
        nf._mensagemEnviada = true;
      }
    });
    salvarNfsLocais();

    modal.classList.add('hidden');
    showToast('Aviso de conclusão enviado. Retornando à galeria.', 'sucesso');
    backToNfGallery();
  };

  modal.classList.remove('hidden');
}

function verificarPopupConclusaoNf(currentNf, numNF) {
  // Manual conclude is now enforced, no automatic modal popup on every save
}

// `idx` é a posição da linha em products (o código pode se repetir na nota).
function saveNfQuantity(idx, value, targetNfNumber = null) {
  const nfNum = targetNfNumber || (activeNfNumbers.length > 0 ? activeNfNumbers[0] : null);
  if (!nfNum || !importedNfs[nfNum]) return;
  const currentNf = importedNfs[nfNum];
  const p = currentNf.products[idx];
  if (p) {
    p.countedQty = value;
    
    // Quantity changed, update stats and table (DO NOT credit inventory until concluded)
    updateNfStats();
    renderNfTable();

    // Reset status flags since it has modified content
    currentNf.info.concluidaEm = null;
    currentNf.info.ultimaContagemEm = new Date().toISOString(); // contando agora: não arquivar
    currentNf._notificadoConclusao = false;
    currentNf._mensagemEnviada = false;
    // Fica só no aparelho; o envio é um único, ao concluir.
    if (!(currentUser && currentUser.nome && currentUser.nome.includes("Treinamento"))) {
      currentNf._pendente = true;
      currentNf._rev = uid();
    }

    salvarNfsLocais();

  }
}

// Coloca a conferência na fila (uma entrada por nota, substituindo a anterior).
// Guarda só a contagem: o estoque é creditado na hora do envio.
function itensDaNota(nf) {
  return (nf.products || []).map((p, idx) => ({ idx, code: p.code, countedQty: p.countedQty }));
}

function enfileirarConferencia(nfKey) {
  const nf = importedNfs[nfKey];
  localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(
    getSyncQueue().filter(i => !(i.type === "NF_CONFERENCIA" && i.nfKey === nfKey))));
  addToSyncQueue({
    type: "NF_CONFERENCIA",
    nfKey,
    rev: nf._rev,
    data: {
      loja: (nf.info && nf.info.targetStore) || currentStore,
      usuario: currentUser ? currentUser.nome : "",
      itens: itensDaNota(nf)
    }
  }, { verificar: false });
}

/**
 * Antes de enviar: relê o estoque e credita a diferença sobre o valor atual.
 * O crédito e as marcas por linha são gravados juntos, sem espera no meio,
 * então um reenvio (ou recarga) encontra diferença zero.
 * Devolve o corpo do envio, null se a leitura falhou, ou "substituida".
 */
async function prepararConferencia(item, lojasLidas) {
  const loja = item.data.loja;
  if (!lojasLidas.has(loja)) {
    if (!(await dbBridge.carregarDoServidor(loja, { timeoutMs: 8000 }))) return null;
    lojasLidas.add(loja);
  }
  if (!getSyncQueue().some(i => idNaFila(i) === idNaFila(item))) return "substituida";

  carregarNfsLocais();
  const nf = importedNfs[item.nfKey];
  let itens = item.data.itens;
  if (nf) {
    creditarEstoqueDaNota(nf, itens);
    salvarNfsLocais();
    itens = itens.map(i => {
      const junto = { ...i };
      if (nf.products[i.idx]) copiarCredito(nf.products[i.idx], junto);
      return junto;
    });
  }
  return { ...item.data, itens };
}

let _concluindoConferencia = false;

function concluirConferenciaAtiva() {
  if (_concluindoConferencia) return;
  if (activeNfNumbers.length === 0) {
    showToast("Nenhuma conferência ativa.", "erro");
    return;
  }

  let totalItens = 0;
  let conferidosCount = 0;
  activeNfNumbers.forEach(numNF => {
    const nf = importedNfs[numNF];
    if (nf && nf.products) {
      totalItens += nf.products.length;
      nf.products.forEach(p => {
        if (p.countedQty !== '') conferidosCount++;
      });
    }
  });

  const msgConfirm = `Deseja concluir a conferência de ${activeNfNumbers.length} nota(s)? (${conferidosCount}/${totalItens} itens informados)`;
  if (!confirm(msgConfirm)) return;

  const chaves = [...activeNfNumbers];
  const treinamento = dbBridge.emTreinamento();
  _concluindoConferencia = true;
  try {
    chaves.forEach(numNF => {
      const currentNf = importedNfs[numNF];
      if (!currentNf) return;

      currentNf.info.concluidaEm = new Date().toISOString();

      if (treinamento) {
        creditarEstoqueDaNota(currentNf, itensDaNota(currentNf)); // só no aparelho
      } else {
        currentNf._pendente = true;
        currentNf._rev = currentNf._rev || uid();
        enfileirarConferencia(numNF);
      }

      if (!currentNf._notificadoConclusao) {
        currentNf._notificadoConclusao = true;
        notificarGestaoConferencia('conclusao', numNF);
      }
    });

    salvarNfsLocais();
  } finally {
    _concluindoConferencia = false;
  }

  // Sem conexão, fica na fila: nada é creditado até o envio.
  processarFilaSync({ silencioso: true }).then(() => {
    if (getSyncQueue().some(i => i.type === "NF_CONFERENCIA" && chaves.includes(i.nfKey))) {
      showToast("Conferência salva no aparelho. O estoque entra quando ela for enviada.", "info");
      if (API_ONLINE) checkApiConnection();
    }
  });

  abrirPopupConclusaoNfeMulti(chaves);
}

function creditarEstoqueDaNota(nf, itens) {
  const linhas = itens
    .map(i => ({ p: nf.products[i.idx], caixas: Number(i.countedQty) || 0, code: String(i.code) }))
    .filter(l => l.p && String(l.p.code) === l.code);
  const totais = new Map(); // soma das linhas do mesmo produto
  linhas.forEach(l => {
    l.unidades = Math.round(l.caixas * (detectBoxMultiplier(null, l.p.description || '') || 1));
    const t = totais.get(l.code) || { unidades: 0, caixas: 0 };
    t.unidades += l.unidades;
    t.caixas += l.caixas;
    totais.set(l.code, t);
  });
  linhas.forEach(l => autoCreditNfProductToInventory(nf.info, l, totais.get(l.code)));
}

// Credita uma linha da nota (o multiplicador vem da descrição na hora do crédito,
// o que cobre NFs importadas por Excel).
function autoCreditNfProductToInventory(nfInfo, { p, caixas, unidades: totalUnits }, totalDoProduto) {
  const targetStore = nfInfo.targetStore || currentStore;
  if (caixas <= 0) return;

  // Buscar item existente diretamente do localStorage da loja de destino
  const key = `cacaushow_db_inventory_${targetStore}_${p.code}`;
  const localData = localStorage.getItem(key);
  let invProd = null;
  if (localData) {
    try {
      invProd = JSON.parse(localData);
    } catch (e) {}
  }

  if (!invProd) {
    invProd = {
      code: p.code,
      barras: p.barras,
      description: p.description,
      validade: p.validade,
      daysRemaining: p.daysRemaining,
      countedQty: ''
    };
  }
  invProd.dataEntrada = nfInfo.emissao;
  invProd.qtdEntradaUnidades = totalDoProduto.unidades;
  invProd.qtdEntradaCaixas = totalDoProduto.caixas;
  // Credita em QTD Inventariada (countedQty) só a DIFERENÇA entre o total de unidades
  // desta conferência e o que já foi creditado antes para esta mesma linha de NF — assim
  // concluir de novo (ex: depois de editar a contagem) nunca soma o total inteiro outra vez.
  const previamenteCreditado = p.stockCreditedUnits || 0;
  const deltaUnidades = totalUnits - previamenteCreditado;
  // Uma linha por produto: se a linha é de um lote vencido, ela passa a valer para o
  // lote novo (senão a entrada ficaria escondida junto com os vencidos).
  if (!previamenteCreditado && deltaUnidades > 0 && isVencido(invProd)) {
    invProd.validade = p.validade && !isVencido(p) ? p.validade : null;
    invProd.daysRemaining = diasParaVencer(invProd.validade);
    invProd.countedQty = '';
  }
  if (deltaUnidades !== 0) {
    const estoqueAtual = invProd.countedQty === '' || invProd.countedQty === undefined || invProd.countedQty === null
      ? 0
      : Number(invProd.countedQty);
    invProd.countedQty = String(Math.max(0, estoqueAtual + deltaUnidades));
    p.stockCreditedUnits = totalUnits;
    p.stockCreditApplied = true;
    p.stockCreditedAt = new Date().toISOString();
  }

  dbBridge.saveInventoryItem(targetStore, invProd);

  // Se a loja de destino for a loja ativa, atualiza também a lista em memória
  if (targetStore === currentStore) {
    let existingIndex = products.findIndex(prod => prod.code === p.code);
    if (existingIndex > -1) {
      products[existingIndex] = {
        ...products[existingIndex],
        validade: invProd.validade ? new Date(invProd.validade) : null,
        countedQty: invProd.countedQty,
        dataEntrada: invProd.dataEntrada,
        qtdEntradaUnidades: invProd.qtdEntradaUnidades,
        qtdEntradaCaixas: invProd.qtdEntradaCaixas
      };
    } else {
      products.push({
        code: invProd.code,
        barras: invProd.barras || '',
        description: invProd.description || 'Produto',
        validade: invProd.validade ? new Date(invProd.validade) : null,
        daysRemaining: invProd.daysRemaining,
        countedQty: invProd.countedQty || '',
        dataEntrada: invProd.dataEntrada || '',
        qtdEntradaUnidades: invProd.qtdEntradaUnidades || 0,
        qtdEntradaCaixas: invProd.qtdEntradaCaixas || 0
      });
    }
    quandoLivre("inventario", () => renderTable());
  }
}

function setNfStatusFilter(filterType) {
  nfStatusFilter = filterType;
  const filterBtns = document.querySelectorAll('.nf-filter-btn');
  filterBtns.forEach(btn => {
    const f = btn.getAttribute('data-nf-filter');
    if (f === filterType) {
      btn.className = "nf-filter-btn px-2.5 py-1 rounded-lg text-xs font-bold transition bg-accent-soft text-ink border border-subtle shadow-sm";
    } else {
      btn.className = "nf-filter-btn px-2.5 py-1 rounded-lg text-xs font-bold transition bg-surface-1 text-ink-muted border border-subtle hover:text-ink";
    }
  });
  renderNfTable();
}

function renderNfTable() {
  const tbody = document.getElementById('nf-inventory-tbody');
  const cardsContainer = document.getElementById('nf-produtos-cards-container');
  if (!tbody || activeNfNumbers.length === 0) return;
  tbody.innerHTML = '';
  if (cardsContainer) cardsContainer.innerHTML = '';

  let totalRendered = 0;

  activeNfNumbers.forEach(numNF => {
    const currentNf = importedNfs[numNF];
    if (!currentNf || !currentNf.products) return;

    currentNf.products.forEach((p, idx) => {
      const counted = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? null : Number(p.countedQty);
      
      let statusText = 'Pendente';
      let statusColorClass = 'text-warning font-extrabold bg-warning-soft px-2.5 py-1 rounded-lg border border-warning';
      let rowBgClass = '';

      if (counted !== null) {
        if (counted === p.nfQty) {
          statusText = `✓ Conforme (${counted}/${p.nfQty})`;
          statusColorClass = 'text-success font-extrabold bg-success-soft px-2.5 py-1 rounded-lg border border-success';
          rowBgClass = 'bg-success-soft/20';
        } else if (counted < p.nfQty) {
          statusText = counted > 0 ? `Parcial (${counted}/${p.nfQty})` : `Pendente (${p.nfQty})`;
          statusColorClass = 'text-warning font-extrabold bg-warning-soft px-2.5 py-1 rounded-lg border border-warning';
          rowBgClass = counted > 0 ? 'bg-warning-soft/20' : '';
        } else {
          const sobra = counted - p.nfQty;
          statusText = `⚠ Sobra (${counted}/${p.nfQty} +${sobra})`;
          statusColorClass = 'text-danger font-extrabold bg-danger-soft px-2.5 py-1 rounded-lg border border-danger';
          rowBgClass = 'bg-danger-soft/20';
        }
      }

      // Aplicar filtro por busca de texto
      if (nfSearchQuery) {
        const descMatch = (p.description || '').toLowerCase().includes(nfSearchQuery);
        const codeMatch = (p.code || '').toLowerCase().includes(nfSearchQuery);
        const eanMatch = (p.barras || '').toLowerCase().includes(nfSearchQuery);
        if (!descMatch && !codeMatch && !eanMatch) return;
      }

      // Aplicar filtro por botão de status
      if (nfStatusFilter !== 'all') {
        if (nfStatusFilter === 'pending' && counted === p.nfQty) return;
        if (nfStatusFilter === 'conforme' && counted !== p.nfQty) return;
        if (nfStatusFilter === 'divergente' && (counted === null || counted === p.nfQty)) return;
      }

      totalRendered++;
      const shortNf = numNF.split('_')[0];
      const countedDisplay = (p.countedQty === undefined || p.countedQty === null) ? '' : p.countedQty;

      // 1. Renderizar Linha na Tabela (Desktop/Kiosk/Tablet)
      const tr = document.createElement('tr');
      tr.id = `nf-row-${numNF}-${idx}`;
      tr.dataset.code = p.code;
      tr.dataset.nf = numNF;
      tr.className = `hover:bg-surface-hover transition-all border-b border-subtle ${rowBgClass}`;
      
      tr.innerHTML = `
        <td class="py-3 px-4">
          <div class="font-semibold text-ink-strong text-xs">${p.description || 'Produto'}</div>
          <div class="text-xs text-ink-muted font-mono mt-0.5 flex flex-wrap items-center gap-1.5">
            <span>Cód: ${p.code}</span>
            ${p.barras ? `<span>| EAN: ${p.barras}</span>` : ''}
            <span class="text-ink font-bold bg-surface-1 px-1.5 py-0.5 rounded border border-subtle">NF: ${shortNf}</span>
          </div>
        </td>
        <td class="py-3 px-4 text-center text-xs text-ink">${p.validade ? formatDate(p.validade) : '-'}</td>
        <td class="py-3 px-4 text-center text-xs text-ink-muted">${p.daysRemaining !== null ? `${p.daysRemaining}d` : '-'}</td>
        <td class="py-3 px-4 text-center font-extrabold text-xs text-ink-strong">${p.nfQty}</td>
        <td class="py-3 px-4 text-center">
          <div class="inline-flex items-center justify-center gap-1">
            <button type="button" class="btn-nf-dec w-7 h-7 bg-surface-2 hover:bg-surface-hover active:scale-95 text-ink font-bold rounded-lg border border-subtle flex items-center justify-center transition" data-code="${p.code}" data-nf="${numNF}" data-idx="${idx}">-</button>
            <input type="number" value="${countedDisplay}" placeholder="0" data-code="${p.code}" data-nf="${numNF}" data-idx="${idx}" class="nf-qty-input w-14 text-center bg-surface-1 border border-subtle text-ink rounded-lg py-1 font-bold text-xs focus:border-accent focus:outline-none" />
            <button type="button" class="btn-nf-inc w-7 h-7 bg-surface-2 hover:bg-surface-hover active:scale-95 text-ink font-bold rounded-lg border border-subtle flex items-center justify-center transition" data-code="${p.code}" data-nf="${numNF}" data-idx="${idx}">+</button>
          </div>
        </td>
        <td class="py-3 px-4 text-center text-xs">
          <span class="${statusColorClass}">${statusText}</span>
        </td>
      `;

      const qtyInput = tr.querySelector('.nf-qty-input');
      if (qtyInput) qtyInput.addEventListener('input', (e) => saveNfQuantity(idx, e.target.value, numNF));
      const btnInc = tr.querySelector('.btn-nf-inc');
      if (btnInc) btnInc.addEventListener('click', () => {
        const cur = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? 0 : Number(p.countedQty);
        saveNfQuantity(idx, (cur + 1).toString(), numNF);
      });
      const btnDec = tr.querySelector('.btn-nf-dec');
      if (btnDec) btnDec.addEventListener('click', () => {
        const cur = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? 0 : Number(p.countedQty);
        if (cur > 0) saveNfQuantity(idx, (cur - 1).toString(), numNF);
      });
      tbody.appendChild(tr);

      // 2. Renderizar Cartão Mobile (Smartphones)
      if (cardsContainer) {
        const card = document.createElement('div');
        card.id = `nf-card-${numNF}-${idx}`;
        card.dataset.code = p.code;
        card.dataset.nf = numNF;
        card.className = `p-3 rounded-xl border border-subtle bg-surface-1 space-y-2.5 transition-all shadow-sm ${rowBgClass}`;
        card.innerHTML = `
          <div class="flex items-start justify-between gap-2">
            <div class="space-y-0.5">
              <div class="font-bold text-ink-strong text-xs leading-snug">${p.description || 'Produto'}</div>
              <div class="text-xs text-ink-muted font-mono flex flex-wrap items-center gap-1">
                <span>Cód: ${p.code}</span>
                ${p.barras ? `<span>| EAN: ${p.barras}</span>` : ''}
              </div>
            </div>
            <span class="${statusColorClass} text-xs whitespace-nowrap shrink-0">${statusText}</span>
          </div>
          <div class="flex items-center justify-between pt-2 border-t border-subtle/50 text-xs">
            <div class="text-xs text-ink-muted font-mono">
              Qtd NF: <strong class="text-ink-strong font-extrabold text-xs">${p.nfQty}</strong>
              ${p.validade ? `<span class="ml-2">Val: ${formatDate(p.validade)}</span>` : ''}
            </div>
            <div class="inline-flex items-center gap-1.5">
              <button type="button" class="btn-nf-card-dec w-8 h-8 bg-surface-2 active:scale-95 text-ink font-bold rounded-lg border border-subtle flex items-center justify-center text-sm shadow-sm">-</button>
              <input type="number" value="${countedDisplay}" placeholder="0" class="nf-card-qty-input w-12 text-center bg-surface-2 border border-subtle text-ink rounded-lg py-1 font-bold text-xs focus:border-accent focus:outline-none" />
              <button type="button" class="btn-nf-card-inc w-8 h-8 bg-surface-2 active:scale-95 text-ink font-bold rounded-lg border border-subtle flex items-center justify-center text-sm shadow-sm">+</button>
            </div>
          </div>
        `;

        const cardInput = card.querySelector('.nf-card-qty-input');
        if (cardInput) cardInput.addEventListener('input', (e) => saveNfQuantity(idx, e.target.value, numNF));
        const cardBtnInc = card.querySelector('.btn-nf-card-inc');
        if (cardBtnInc) cardBtnInc.addEventListener('click', () => {
          const cur = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? 0 : Number(p.countedQty);
          saveNfQuantity(idx, (cur + 1).toString(), numNF);
        });
        const cardBtnDec = card.querySelector('.btn-nf-card-dec');
        if (cardBtnDec) cardBtnDec.addEventListener('click', () => {
          const cur = (p.countedQty === '' || p.countedQty === undefined || p.countedQty === null) ? 0 : Number(p.countedQty);
          if (cur > 0) saveNfQuantity(idx, (cur - 1).toString(), numNF);
        });

        cardsContainer.appendChild(card);
      }
    });
  });

  if (totalRendered === 0) {
    const emptyHtml = `
      <div class="py-8 text-center text-ink-muted text-xs">
        <svg class="ico-svg text-xl mb-2 block" aria-hidden="true"><use href="#ico-filter-circle-xmark"></use></svg>
        Nenhum produto encontrado com os filtros atuais.
      </div>
    `;
    const trEmpty = document.createElement('tr');
    trEmpty.innerHTML = `<td colspan="6">${emptyHtml}</td>`;
    tbody.appendChild(trEmpty);
    if (cardsContainer) cardsContainer.innerHTML = emptyHtml;
  }
}

function triggerInventoryStartedNotification() {
  const ano = new Date().getFullYear();
  const mes = new Date().getMonth();
  const storageKey = `inv_started_${ano}_${mes}_${currentStore}`;
  if (!localStorage.getItem(storageKey)) {
    localStorage.setItem(storageKey, "true");
    fetch('/api/notificar-gestao', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destinatarios: ['Bruno', 'Isabella', 'Alexandra'],
        assunto: `📋 Inventário Iniciado - Operação ${getLojaNomePorCodigo(currentStore)}`,
        mensagem: `A colaboradora ${currentUser.nome} iniciou a contagem física do Inventário de Estoque na Operação ${getLojaNomePorCodigo(currentStore)}.`,
        operador: currentUser.nome
      })
    }).catch(err => console.error('Erro na notificação de início de inventário:', err));
  }
}

function renderTable() {
  const tbody = document.getElementById('inventory-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  // Update top stats dynamically
  let totalCount = 0;
  let redCount = 0;
  let orangeCount = 0;
  let greenCount = 0;

  const now = new Date();
  const dToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  let vencidosCount = 0;
  products.forEach(p => {
    p.daysRemaining = diasParaVencer(p.validade);
    if (isZerado(p)) return;
    if (isVencido(p)) {
      vencidosCount++;
      return; // vencido sai da lista e dos contadores; fica no filtro "Vencidos"
    }

    totalCount++;
    if (p.daysRemaining !== null) {
      if (p.daysRemaining <= 20) {
        redCount++;
      } else if (p.daysRemaining <= 40) {
        orangeCount++;
      } else {
        greenCount++;
      }
    } else {
      greenCount++;
    }
  });

  const statTotal = document.getElementById('stat-total-products');
  const statRed = document.getElementById('stat-red');
  const statOrange = document.getElementById('stat-orange');
  const statGreen = document.getElementById('stat-green');

  if (statTotal) statTotal.textContent = totalCount;
  if (statRed) statRed.textContent = redCount;
  if (statOrange) statOrange.textContent = orangeCount;
  if (statGreen) statGreen.textContent = greenCount;

  // Style active/inactive filter buttons
  const btnAll = document.getElementById('filter-all');
  const btnRed = document.getElementById('filter-red');
  const btnOrange = document.getElementById('filter-orange');
  const btnGreen = document.getElementById('filter-green');

  // O estado selecionado aparece pelo anel, sem mudar a cor do botão.
  [["filter-all", "all", "bg-accent-soft text-ink"], ["filter-red", "red", "inv-critico"], ["filter-orange", "orange", "inv-alerta"],
    ["filter-green", "green", "inv-ok"], ["filter-vencidos", "vencidos", "inv-vencido"]].forEach(([id, filtro, cor]) => {
    const btn = document.getElementById(id);
    if (btn) btn.className = `px-3 py-2 rounded-xl text-xs font-bold transition shadow-md ${cor} ${currentFilter === filtro ? "filtro-ativo" : ""}`;
  });
  const btnVencidos = document.getElementById("filter-vencidos");
  if (btnVencidos) btnVencidos.textContent = `Vencidos (${vencidosCount})`;

  products.sort((a, b) => {
    if (a.daysRemaining === null && b.daysRemaining === null) return 0;
    if (a.daysRemaining === null) return 1;
    if (b.daysRemaining === null) return -1;
    return a.daysRemaining - b.daysRemaining;
  });

  // Filter products based on search query and current filter
  const filteredProducts = products.filter(p => {
    const matchesSearch = !searchQuery || 
      (p.description && p.description.toLowerCase().includes(searchQuery)) ||
      (p.code && p.code.toLowerCase().includes(searchQuery)) ||
      (p.barras && p.barras.toLowerCase().includes(searchQuery));
      
    if (!matchesSearch) return false;

    if (isZerado(p)) return false;
    if (currentFilter === 'vencidos') return isVencido(p);
    if (isVencido(p)) return false;
    if (currentFilter === 'all') return true;
    if (currentFilter === 'red') {
      return p.daysRemaining !== null && p.daysRemaining <= 20;
    } else if (currentFilter === 'orange' || currentFilter === 'yellow') {
      return p.daysRemaining !== null && p.daysRemaining > 20 && p.daysRemaining <= 40;
    } else if (currentFilter === 'green') {
      return p.daysRemaining === null || p.daysRemaining > 40;
    }
    return true;
  });

  filteredProducts.forEach(p => {
    let status = 'ok';
    let rotulo = 'No Prazo';
    if (p.daysRemaining === null) { status = 'semval'; rotulo = 'Sem Validade'; }
    else if (p.daysRemaining < 0) { status = 'vencido'; rotulo = 'Vencido'; }
    else if (p.daysRemaining <= 20) { status = 'critico'; rotulo = 'Crítico'; }
    else if (p.daysRemaining <= 40) { status = 'alerta'; rotulo = 'Alerta'; }
    const urgentSignal = `<span class="inv-tag inv-${status}">${rotulo}</span>`;

    // Buscar o COD_PROD de 7 dígitos vindo dos XMLs das NF-e
    let rawCode = p.code || '';
    if (p.barras && localStorage.getItem(`nfe_cprod_${p.barras}`)) {
      rawCode = localStorage.getItem(`nfe_cprod_${p.barras}`);
    } else if (p.description && localStorage.getItem(`nfe_cprod_desc_${p.description.trim().toUpperCase()}`)) {
      rawCode = localStorage.getItem(`nfe_cprod_desc_${p.description.trim().toUpperCase()}`);
    }

    let cod7 = rawCode.toString().replace(/\D/g, '');
    if (cod7.length > 0 && cod7.length < 7) {
      cod7 = cod7.padStart(7, '0');
    } else if (cod7.length > 7) {
      cod7 = cod7.slice(-7);
    } else if (!cod7) {
      cod7 = (p.code || '0000000').toString().padStart(7, '0').slice(-7);
    }

    const tr = document.createElement('tr');
    tr.className = `transition-all border-b border-subtle inv-linha inv-linha-${status}`;
    tr.innerHTML = `
      <td class="py-3 px-4">
        <div class="font-mono text-xs text-ink-muted font-extrabold ">${cod7}</div>
      </td>
      <td class="py-3 px-4 text-ink-strong font-medium text-xs">${p.description}</td>
      <td class="py-3 px-4 text-center font-mono text-xs text-ink-muted">${p.dataEntrada || '-'}</td>
      <td class="py-3 px-4 text-center font-bold text-xs text-ink">${p.qtdEntradaCaixas ? `${p.qtdEntradaCaixas} CX` : '-'}</td>
      <td class="py-3 px-4 text-center">
        <input type="date" value="${dateToInputVal(p.validade)}" class="validade-input bg-surface-2 border border-subtle rounded px-2 py-1 text-ink text-xs" />
      </td>
      <td class="py-3 px-4 text-center text-xs font-bold">${p.daysRemaining !== null ? `${p.daysRemaining} dias` : 'N/A'} ${urgentSignal}${status === 'vencido' ? '<button type="button" class="btn-baixa inv-baixa">Dar baixa</button>' : ''}</td>
      <td class="py-3 px-4 text-center">
        <input type="number" value="${p.countedQty}" data-code="${p.code}" placeholder="—" class="qty-input w-20 text-center bg-surface-2 border border-subtle rounded py-1 text-ink font-bold text-sm focus:border-accent focus:ring-2 focus:ring-accent transition-all" />
      </td>
    `;

    const qtyInput = tr.querySelector('.qty-input');
    qtyInput.addEventListener('input', (e) => {
      p.countedQty = e.target.value;
      dbBridge.saveInventoryItem(currentStore, p);
      triggerInventoryStartedNotification();
    });
    qtyInput.addEventListener('change', () => ocultarSeZerado(p));

    const validadeInput = tr.querySelector('.validade-input');
    validadeInput.addEventListener('change', (e) => {
      const d = e.target.value ? new Date(e.target.value + 'T12:00:00') : null;
      // O campo dispara "change" no meio da digitação do ano (0002, 0020…).
      if (d && d.getFullYear() < 2000) return;
      const eraVencido = isVencido(p);
      p.validade = d;
      p.daysRemaining = diasParaVencer(d);
      dbBridge.saveInventoryItem(currentStore, p);
      if (!eraVencido && isVencido(p)) showToast("Produto movido para Vencidos.", "info");
      triggerInventoryStartedNotification();
      renderTable();
    });

    tr.querySelector('.btn-baixa')?.addEventListener('click', () => darBaixaVencido(p));
    tbody.appendChild(tr);
  });

  renderInventoryCards(filteredProducts);
}

// Lista em cartões de "Inventário de Estoque" — casca compacta only (ver
// .density-compact .inv-produtos-cards em style.css). Mesma lista já
// filtrada/ordenada que alimenta #inventory-tbody, e o input de quantidade
// grava no MESMO objeto `p` que a tabela usa — tocar aqui equivale a editar
// a linha correspondente na tabela.
function renderInventoryCards(filteredProducts) {
  const box = document.getElementById('inv-produtos-cards');
  if (!box) return;
  box.innerHTML = '';

  filteredProducts.forEach(p => {
    let statusClass = 'ok';
    let statusLabel = 'No Prazo';
    if (p.daysRemaining === null) {
      statusClass = 'sem-validade';
      statusLabel = 'Sem Validade';
    } else if (p.daysRemaining < 0) {
      statusClass = 'vencido';
      statusLabel = 'Vencido';
    } else if (p.daysRemaining <= 20) {
      statusClass = 'critico';
      statusLabel = 'Crítico';
    } else if (p.daysRemaining <= 40) {
      statusClass = 'alerta';
      statusLabel = 'Alerta';
    }

    let rawCode = p.code || '';
    if (p.barras && localStorage.getItem(`nfe_cprod_${p.barras}`)) {
      rawCode = localStorage.getItem(`nfe_cprod_${p.barras}`);
    } else if (p.description && localStorage.getItem(`nfe_cprod_desc_${p.description.trim().toUpperCase()}`)) {
      rawCode = localStorage.getItem(`nfe_cprod_desc_${p.description.trim().toUpperCase()}`);
    }
    let cod7 = rawCode.toString().replace(/\D/g, '');
    if (cod7.length > 0 && cod7.length < 7) {
      cod7 = cod7.padStart(7, '0');
    } else if (cod7.length > 7) {
      cod7 = cod7.slice(-7);
    } else if (!cod7) {
      cod7 = (p.code || '0000000').toString().padStart(7, '0').slice(-7);
    }

    const validadeFmt = p.validade && !isNaN(new Date(p.validade).getTime()) ? formatDate(new Date(p.validade)) : '—';
    const diasTexto = p.daysRemaining !== null ? ` · ${p.daysRemaining} dias` : '';

    const card = document.createElement('div');
    card.className = `inv-produto-card ${statusClass}`;
    card.innerHTML = `
      <div class="inv-produto-card-top">
        <span class="inv-produto-card-cod">${cod7}</span>
        <span class="inv-produto-card-status">${statusLabel}</span>
      </div>
      <div class="inv-produto-card-nome">${p.description}</div>
      <div class="inv-produto-card-meta">Validade: ${validadeFmt}${diasTexto}${p.qtdEntradaCaixas ? ` · Entrada: ${p.qtdEntradaCaixas} CX` : ''}</div>
      <div class="inv-produto-card-qtd">
        <label>QTD Inventariada</label>
        <input type="number" value="${p.countedQty}" data-code="${p.code}" placeholder="—" class="qty-input inv-produto-card-input" />
      </div>
      ${statusClass === 'vencido' ? `
      <div class="inv-produto-card-qtd">
        <label>Corrigir validade</label>
        <input type="date" value="${dateToInputVal(p.validade)}" class="validade-cartao inv-produto-card-input" />
      </div>
      <button type="button" class="btn-baixa inv-baixa">Dar baixa</button>` : ''}
    `;

    const qtyInput = card.querySelector('.qty-input');
    qtyInput.addEventListener('input', (e) => {
      p.countedQty = e.target.value;
      dbBridge.saveInventoryItem(currentStore, p);
      triggerInventoryStartedNotification();
    });
    qtyInput.addEventListener('change', () => ocultarSeZerado(p));

    card.querySelector('.btn-baixa')?.addEventListener('click', () => darBaixaVencido(p));
    card.querySelector('.validade-cartao')?.addEventListener('change', (e) => {
      const d = e.target.value ? new Date(e.target.value + 'T12:00:00') : null;
      if (!d || d.getFullYear() < 2000) return;
      p.validade = d;
      dbBridge.saveInventoryItem(currentStore, p);
      renderTable();
    });

    box.appendChild(card);
  });
}

// As NF-es conferidas realimentam o inventário: marca o item para a baixa não voltar.
function marcarBaixaNasNfs(loja, code) {
  Object.keys(importedNfs || {}).forEach(numNF => {
    const nf = importedNfs[numNF];
    if (!nf || String((nf.info && nf.info.targetStore) || loja) !== String(loja)) return;
    const itens = (nf.products || []).filter(x => String(x.code) === String(code) && !x.stockCreditApplied);
    itens.forEach(x => { x.stockCreditApplied = true; });
    // Nota pendente leva a marca junto na conclusão: não regravar o rascunho.
    if (itens.length && !nf._pendente && !dbBridge.emTreinamento()) {
      fetch(`${API_BASE}/nfs/${encodeURIComponent(numNF)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ info: nf.info, products: nf.products })
      }).catch(err => console.error("Erro ao registrar a baixa na NF-e:", err));
    }
  });
  localStorage.setItem("cacaushow_imported_nfs", JSON.stringify(importedNfs));
}

// Baixa de um produto vencido: apaga a linha do inventário da loja (sem volta).
async function darBaixaVencido(p) {
  if (!API_ONLINE) { showToast("Sem conexão: não é possível dar baixa agora.", "warning"); return; }
  const loja = currentStore;
  const ok = await showConfirm(`Dar baixa em "${p.description}"? O registro é apagado do inventário desta operação e não dá para desfazer.`,
    { title: "Dar baixa", confirmText: "Dar baixa" });
  if (!ok) return;
  // Um envio atrasado recriaria o item: tira da fila e espera o que já saiu.
  dbBridge.descartarPendente(loja, p.code);
  if (dbBridge.envioEmCurso) await dbBridge.envioEmCurso;
  try {
    const usuario = encodeURIComponent(currentUser ? currentUser.nome : "");
    if (!dbBridge.emTreinamento()) {
      const res = await fetch(`${API_BASE}/inventario/${encodeURIComponent(loja)}/${encodeURIComponent(p.code)}?usuario=${usuario}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    }
  } catch (e) {
    console.error("Erro ao dar baixa:", e);
    showToast("Não foi possível dar baixa. Tente de novo.", "erro");
    return;
  }
  localStorage.removeItem(`cacaushow_db_inventory_${loja}_${p.code}`);
  marcarBaixaNasNfs(loja, p.code);
  const i = products.findIndex(x => String(x.code) === String(p.code));
  if (i > -1) products.splice(i, 1);
  renderTable();
  agendarAtualizacaoAvisos();
}

function exportExcel() {
  if (products.length === 0) {
    showToast("Nenhum produto cadastrado para exportação de inventário.", "warning");
    return;
  }

  // Padrão solicitado: 1 coluna "COD_PROD" (código de 7 dígitos) e 1 coluna "QTDE_INV" (quantidade inventariada)
  const header = ['COD_PROD', 'QTDE_INV'];
  const rows = [header];

  products.filter(p => !isVencido(p)).forEach(p => {
    // Buscar código de 7 dígitos extraído da NF-e (XML) por EAN/Barras ou Descrição do produto
    let rawCode = p.code || '';
    if (p.barras && localStorage.getItem(`nfe_cprod_${p.barras}`)) {
      rawCode = localStorage.getItem(`nfe_cprod_${p.barras}`);
    } else if (p.description && localStorage.getItem(`nfe_cprod_desc_${p.description.trim().toUpperCase()}`)) {
      rawCode = localStorage.getItem(`nfe_cprod_desc_${p.description.trim().toUpperCase()}`);
    }

    // Formatar código garantindo exatamente 7 dígitos numéricos
    let cod7 = rawCode.toString().replace(/\D/g, '');
    if (cod7.length > 0 && cod7.length < 7) {
      cod7 = cod7.padStart(7, '0');
    } else if (cod7.length > 7) {
      cod7 = cod7.slice(-7);
    } else if (!cod7) {
      cod7 = (p.code || '0000000').toString().padStart(7, '0').slice(-7);
    }

    const qtdeInv = p.countedQty === '' ? 0 : Number(p.countedQty);
    rows.push([cod7, qtdeInv]);
  });

  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "INVENTARIO");

  // Padrão de 1 arquivo por loja, sempre em .xlsx (Office Open XML). O
  // bookType é explícito porque o SheetJS infere o formato pela extensão —
  // antes o nome terminava em .xls e saía BIFF8 legado.
  const filename = `INVENTARIO_LOJA_${currentStore}.xlsx`;
  XLSX.writeFile(workbook, filename, { bookType: 'xlsx' });

  // Marcar conclusão do inventário da loja atual no localStorage
  const ano = new Date().getFullYear();
  const mes = new Date().getMonth();
  const storeKey = `inv_completed_${ano}_${mes}_${currentStore}`;
  const jaNotificadoConclusaoIndividual = localStorage.getItem(storeKey) !== null;
  localStorage.setItem(storeKey, JSON.stringify({
    concluidoEm: new Date().toISOString(),
    operador: currentUser.nome,
    loja: currentStore,
    totalItens: products.filter(p => !isVencido(p)).length
  }));

  const lojasRequeridas = ['9175', '4304'];
  const lojasConcluidas = lojasRequeridas.filter(lj => {
    return localStorage.getItem(`inv_completed_${ano}_${mes}_${lj}`) !== null;
  });

  showToast(`Inventário da Operação ${currentStore} concluído e exportado com sucesso!`, 'success');

  // Notificar conclusão da loja individual (apenas uma vez por loja/mês, mesmo que o
  // arquivo seja reexportado várias vezes — evita o disparo de dezenas de e-mails duplicados)
  if (!jaNotificadoConclusaoIndividual) {
    fetch('/api/notificar-gestao', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destinatarios: ['Bruno', 'Isabella', 'Alexandra'],
        assunto: `🎉 Inventário Finalizado - Operação ${getLojaNomePorCodigo(currentStore)}`,
        mensagem: `O Inventário de Estoque da Operação ${getLojaNomePorCodigo(currentStore)} foi concluído e exportado por ${currentUser.nome}. Total de itens inventariados: ${products.length}.`,
        operador: currentUser.nome
      })
    }).catch(err => console.error('Erro na notificação de conclusão individual:', err));
  }

  // Se TODAS as lojas concluírem o Inventário Mensal, notificar Bruno, Isabella e Alexandra
  if (lojasConcluidas.length === lojasRequeridas.length) {
    const notifTodasConcluidasKey = `inv_notif_todas_lojas_${ano}_${mes}`;
    if (!localStorage.getItem(notifTodasConcluidasKey)) {
      localStorage.setItem(notifTodasConcluidasKey, "true");

      const mesNome = new Date().toLocaleString('pt-BR', { month: 'long' });
      fetch('/api/notificar-gestao', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          destinatarios: ['Bruno', 'Isabella', 'Alexandra'],
          assunto: `🎉 INVENTÁRIO MENSAL CONCLUÍDO - TODAS AS OPERAÇÕES (${mesNome.toUpperCase()}/${ano})`,
          mensagem: `Todas as 2 operações (Marambaia - 9175 e Icoaraci - 4304) concluíram o Inventário Mensal Obrigatório! Os arquivos de exportação no padrão COD_PROD / QTDE_INV foram gerados com sucesso.`,
          operador: currentUser.nome
        })
      }).catch(err => console.error('Erro na notificação de conclusão total:', err));

      showModal(
        `🎉 PARABÉNS!\n\nTodas as operações (Marambaia e Icoaraci) concluíram o Inventário Mensal Obrigatório!\n\nNotificação enviada com sucesso para Bruno, Isabella e Alexandra.`,
        {
          icon: "🚀",
          title: "Inventário Mensal Finalizado",
          btnText: "Excelente",
          btnClass: "bg-success-soft hover:bg-success-hover text-ink font-bold"
        }
      );
    }
  }
}

// ==========================================================================
// CONFIGURAÇÕES: LÓGICA DE UI E EVENTOS
// ==========================================================================
function inicializarPainelConfiguracoes() {
  if (!currentUser) return;

  renderNotificationTable();

  // Atualizar informações do sobre
  const configUserInfo = document.getElementById("config-user-info");
  if (configUserInfo) {
    configUserInfo.textContent = `${currentUser.nome} (${currentUser.role === 'owner' ? 'Administrador' : 'Consultor'})`;
  }
  
  // Status da conexão
  const connBadge = document.getElementById("config-connection-badge");
  if (connBadge) {
    connBadge.textContent = API_ONLINE ? "Conectado" : "Modo Offline";
    connBadge.className = `px-3 py-1 rounded-full text-xs font-bold ${
      API_ONLINE ? 'bg-success-soft border border-success text-success' : 'bg-danger-soft border border-danger text-danger'
    }`;
  }

  // Preencher campos
  const configTimeoutSelect = document.getElementById("config-timeout-select");
  if (configTimeoutSelect) configTimeoutSelect.value = config.sessionTimeout !== undefined ? config.sessionTimeout : "1800";

  atualizarBotaoCadastroBiometria();

  // Mostrar aba do WhatsApp se for owner/administrador
  const cardWa = document.getElementById("config-card-whatsapp");
  if (currentUser.role === "owner") {
    if (cardWa) cardWa.classList.remove("hidden");
    
    function getBadgeHtml(value) {
      const val = (value || "").trim();
      if (!val) return `<span class="badge-wa px-2 py-0.5 rounded text-xs font-bold bg-warning-soft text-warning"><svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-minus"></use></svg> Pendente</span>`;
      if (val.startsWith("https://chat.whatsapp.com/")) return `<span class="badge-wa px-2 py-0.5 rounded text-xs font-bold bg-success-soft text-success"><svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-check"></use></svg> Configurado</span>`;
      return `<span class="badge-wa px-2 py-0.5 rounded text-xs font-bold bg-danger-soft text-danger"><svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-exclamation"></use></svg> Link Inválido</span>`;
    }

    // Renderizar inputs Cacau Show
    const containerCacau = document.getElementById("config-wa-cacau-inputs");
    if (containerCacau) {
      containerCacau.innerHTML = "";
      Object.keys(WHATSAPP_GRUPOS).forEach(loja => {
        const value = WHATSAPP_GRUPOS[loja] || "";
        const field = document.createElement("div");
        field.className = "field";
        field.innerHTML = `
          <label class="block text-xs text-muted font-semibold mb-1 flex justify-between items-center">
            <span>${opLabel(loja)}</span>
            <span class="status-badge">${getBadgeHtml(value)}</span>
          </label>
          <input type="text" class="w-full bg-paper border border-border rounded-lg p-2 text-ink text-xs focus:outline-none focus:border-gold config-wa-cacau-input" data-loja="${loja}" value="${value}" placeholder="Link do grupo...">
        `;
        containerCacau.appendChild(field);
        
        // Validação em tempo real
        field.querySelector("input").addEventListener("input", (e) => {
          field.querySelector(".status-badge").innerHTML = getBadgeHtml(e.target.value);
        });
      });
    }

  } else {
    if (cardWa) cardWa.classList.add("hidden");
  }

  // Mostrar card de Localização/Horário/Meta das Operações para Líder de Operações/Owner
  const cardOperacoes = document.getElementById("config-card-operacoes");
  const mostrarOperacoes = currentUser.role === "owner" || currentUser.role === "consultora_dashboard";
  if (cardOperacoes) cardOperacoes.classList.toggle("hidden", !mostrarOperacoes);
  if (mostrarOperacoes) {
    const tbody = document.getElementById("config-operacoes-tbody");
    if (tbody) {
      tbody.innerHTML = "";
      // Lista fixa de operações conhecidas — nunca Object.keys(LOJAS_GEOLOC)
      // direto: esse objeto só recebe merges (Object.assign) ao longo do
      // carregamento e pode acumular chaves indevidas se algum valor salvo
      // vier malformado, o que faria a tabela exibir linhas de lixo.
      LOJAS.forEach(operacao => {
        const geo = LOJAS_GEOLOC[operacao] || { lat: 0, lng: 0 };
        const cfg = OPERACOES_CONFIG[operacao] || { abertura: "09:00", fechamento: "22:00" };
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td class="py-2 px-2 font-bold">${operacao}</td>
          <td class="py-2 px-2"><input type="number" step="0.0001" class="w-24 bg-paper border border-border rounded-lg p-1.5 text-ink text-xs config-op-lat" data-operacao="${operacao}" value="${geo.lat}"></td>
          <td class="py-2 px-2">
            <div class="flex items-center gap-1.5">
              <input type="number" step="0.0001" class="w-24 bg-paper border border-border rounded-lg p-1.5 text-ink text-xs config-op-lng" data-operacao="${operacao}" value="${geo.lng}">
              <button type="button" class="btn-secondary config-op-escolher-mapa" data-operacao="${operacao}" title="Escolher localização no mapa" style="padding: 6px 8px; font-size: 12px; white-space: nowrap;">
                <svg class="ico-svg" aria-hidden="true"><use href="#ico-map-location-dot"></use></svg>
              </button>
            </div>
          </td>
          <td class="py-2 px-2"><input type="time" class="bg-paper border border-border rounded-lg p-1.5 text-ink text-xs config-op-abertura" data-operacao="${operacao}" value="${cfg.abertura}"></td>
          <td class="py-2 px-2"><input type="time" class="bg-paper border border-border rounded-lg p-1.5 text-ink text-xs config-op-fechamento" data-operacao="${operacao}" value="${cfg.fechamento}"></td>
        `;
        tbody.appendChild(tr);
      });
      tbody.querySelectorAll(".config-op-escolher-mapa").forEach(btn => {
        btn.onclick = () => abrirMapaLocalizacao(btn.dataset.operacao);
      });
    }
  }

  // O raio da cerca virtual mora dentro do próprio card de Operações (ele
  // delimita justamente as coordenadas da tabela acima).
  if (mostrarOperacoes) {
    const inputRaio = document.getElementById("config-geofence-raio");
    if (inputRaio) inputRaio.value = GEOFENCE_RAIO_METROS;
  }

  // Card "Dados do Contador" (envio manual da Folha de Ponto) — Owner
  const cardContador = document.getElementById("config-card-contador");
  const mostrarContador = currentUser.role === "owner";
  if (cardContador) cardContador.classList.toggle("hidden", !mostrarContador);
  if (mostrarContador) {
    const inputNome = document.getElementById("config-contador-nome");
    const inputEmail = document.getElementById("config-contador-email");
    if (inputNome) inputNome.value = config.contadorNome || "";
    if (inputEmail) inputEmail.value = config.contadorEmail || "";
  }

  aplicarFiltroConfiguracoes();
}

// --------------------------------------------------------------------------
// Busca dentro do painel: filtra os cards pelo texto visível + as palavras-chave
// em data-config-busca. Cards ocultos por perfil continuam ocultos.
// --------------------------------------------------------------------------
function aplicarFiltroConfiguracoes() {
  const input = document.getElementById("config-busca");
  const grid = document.getElementById("config-grid");
  if (!input || !grid) return;

  const termo = input.value.trim().toLowerCase();
  // Sem acentos, para "operacoes" achar "Operações".
  const RE_ACENTOS = new RegExp("[\\u0300-\\u036f]", "g");
  const normalizar = (s) => s.normalize("NFD").replace(RE_ACENTOS, "").toLowerCase();
  const alvo = normalizar(termo);

  Array.from(grid.children).forEach(card => {
    // Sem termo: devolve o card ao controle de visibilidade original (perfil).
    if (!alvo) {
      if (card.dataset.configOculto === "1") card.classList.add("hidden");
      else if (card.dataset.configOculto === "0") card.classList.remove("hidden");
      delete card.dataset.configOculto;
      return;
    }

    // Guarda o estado original de visibilidade na primeira filtragem.
    if (card.dataset.configOculto === undefined) {
      card.dataset.configOculto = card.classList.contains("hidden") ? "1" : "0";
    }
    if (card.dataset.configOculto === "1") return; // oculto por perfil: nunca reaparece na busca

    const texto = normalizar(`${card.dataset.configBusca || ""} ${card.textContent || ""}`);
    const casa = texto.includes(alvo);
    card.classList.toggle("hidden", !casa);

    // Card recolhido que deu match: abre sozinho, senão a busca "acha" algo que
    // continua escondido dentro do card.
    if (casa) {
      const toggle = card.querySelector(".config-toggle");
      if (toggle && toggle.getAttribute("aria-expanded") !== "true") toggle.click();
    }
  });
}

const btnForcarAtualizacao = document.getElementById("config-btn-forcar-atualizacao");
if (btnForcarAtualizacao) {
  btnForcarAtualizacao.addEventListener("click", async () => {
    btnForcarAtualizacao.disabled = true;
    btnForcarAtualizacao.innerHTML = '<svg class="ico-svg ico-spin" aria-hidden="true"><use href="#ico-spinner"></use></svg> Atualizando...';
    try {
      // Só limpa Cache Storage (arquivos estáticos) e desregistra o Service
      // Worker — nunca IndexedDB/localStorage, para não perder registros de
      // ponto ainda não sincronizados.
      if ("caches" in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
    } catch (e) {
      console.error("Erro ao forçar atualização do app:", e);
    }
    window.location.reload();
  });
}

// --- Picker de localização das operações no mapa (Leaflet/OpenStreetMap, sem chave de API) ---
let mapaLocalizacaoInstance = null;
let mapaLocalizacaoMarker = null;
let mapaLocalizacaoOperacaoAtiva = null;
let mapaLocalizacaoCoordsSelecionadas = null;

// Os ícones padrão do Leaflet apontam para caminhos relativos que só existem
// quando um bundler copia os assets do pacote — carregando via CDN, o pino
// fica invisível se não apontarmos essas URLs explicitamente.
function configurarIconesLeaflet() {
  if (typeof L === "undefined" || L.Icon.Default.prototype._iconsConfigurados) return;
  L.Icon.Default.mergeOptions({
    iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
    iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
    shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png"
  });
  L.Icon.Default.prototype._iconsConfigurados = true;
}

function selecionarPontoMapa(lat, lng, accuracy) {
  mapaLocalizacaoCoordsSelecionadas = { lat, lng };
  if (mapaLocalizacaoMarker) {
    mapaLocalizacaoMarker.setLatLng([lat, lng]);
  } else {
    mapaLocalizacaoMarker = L.marker([lat, lng], { draggable: true }).addTo(mapaLocalizacaoInstance);
    mapaLocalizacaoMarker.on("dragend", () => {
      const pos = mapaLocalizacaoMarker.getLatLng();
      selecionarPontoMapa(pos.lat, pos.lng);
    });
  }
  const coordsLabel = document.getElementById("mapa-localizacao-coords");
  if (coordsLabel) {
    coordsLabel.textContent = accuracy
      ? `Selecionado pelo GPS: ${lat.toFixed(6)}, ${lng.toFixed(6)} (precisão: ${Math.round(accuracy)}m)`
      : `Selecionado: ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  }
  const btnConfirmar = document.getElementById("btn-mapa-localizacao-confirmar");
  if (btnConfirmar) btnConfirmar.disabled = false;
}

// Lê o GPS do próprio aparelho de quem está configurando — precisa estar
// fisicamente dentro da loja para o pino sair mais preciso que clicar no
// mapa de olho, que é a causa mais comum de cerca virtual desalinhada.
function usarGpsAtualMapaLocalizacao() {
  const btn = document.getElementById("btn-mapa-localizacao-gps");
  if (!navigator.geolocation) {
    showToast("Este navegador não suporta geolocalização.", "erro");
    return;
  }
  if (!mapaLocalizacaoInstance) return;

  const textoOriginal = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<svg class="ico-svg ico-spin" aria-hidden="true"><use href="#ico-spinner"></use></svg> Obtendo localização…';

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.disabled = false;
      btn.innerHTML = textoOriginal;
      const { latitude, longitude, accuracy } = pos.coords;
      mapaLocalizacaoInstance.setView([latitude, longitude], 18);
      selecionarPontoMapa(latitude, longitude, accuracy);
      if (accuracy > 30) {
        showToast(`Localização obtida, mas com precisão baixa (${Math.round(accuracy)}m). Se possível, tente de novo perto de uma janela ou área aberta.`, "erro");
      }
    },
    (err) => {
      btn.disabled = false;
      btn.innerHTML = textoOriginal;
      console.warn("Erro ao obter GPS no picker de localização:", err);
      showToast("Não foi possível obter sua localização atual. Verifique a permissão de GPS do navegador.", "erro");
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
  );
}

function abrirMapaLocalizacao(operacao) {
  if (typeof L === "undefined") {
    showToast("Não foi possível carregar o mapa (sem conexão com o CDN). Tente novamente.", "erro");
    return;
  }
  configurarIconesLeaflet();

  const modal = document.getElementById("modal-mapa-localizacao");
  const tituloOperacao = document.getElementById("mapa-localizacao-operacao");
  const coordsLabel = document.getElementById("mapa-localizacao-coords");
  const btnConfirmar = document.getElementById("btn-mapa-localizacao-confirmar");
  if (!modal) return;

  mapaLocalizacaoOperacaoAtiva = operacao;
  mapaLocalizacaoCoordsSelecionadas = null;
  if (tituloOperacao) tituloOperacao.textContent = operacao;
  if (coordsLabel) coordsLabel.textContent = "Nenhum ponto selecionado ainda.";
  if (btnConfirmar) btnConfirmar.disabled = true;

  const latInput = document.querySelector(`.config-op-lat[data-operacao="${operacao}"]`);
  const lngInput = document.querySelector(`.config-op-lng[data-operacao="${operacao}"]`);
  const latAtual = latInput ? parseFloat(latInput.value) || 0 : 0;
  const lngAtual = lngInput ? parseFloat(lngInput.value) || 0 : 0;
  const temCoordenadas = latAtual !== 0 || lngAtual !== 0;
  // Centro padrão quando a operação ainda não tem coordenadas: Belém/PA, onde
  // ficam as lojas.
  const centro = temCoordenadas ? [latAtual, lngAtual] : [-1.4558, -48.4902];

  modal.classList.remove("hidden");

  // O mapa precisa existir no DOM e estar visível antes de medir seu tamanho
  // (Leaflet calcula dimensões na criação) — por isso o setTimeout após tirar
  // o "hidden" do modal.
  setTimeout(() => {
    if (!mapaLocalizacaoInstance) {
      mapaLocalizacaoInstance = L.map("mapa-localizacao-mapa");
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19
      }).addTo(mapaLocalizacaoInstance);
      mapaLocalizacaoInstance.on("click", (e) => selecionarPontoMapa(e.latlng.lat, e.latlng.lng));
    }
    mapaLocalizacaoInstance.setView(centro, temCoordenadas ? 17 : 13);
    mapaLocalizacaoInstance.invalidateSize();

    if (mapaLocalizacaoMarker) {
      mapaLocalizacaoInstance.removeLayer(mapaLocalizacaoMarker);
      mapaLocalizacaoMarker = null;
    }
    if (temCoordenadas) selecionarPontoMapa(latAtual, lngAtual);
  }, 50);
}

const btnMapaLocalizacaoGps = document.getElementById("btn-mapa-localizacao-gps");
if (btnMapaLocalizacaoGps) {
  btnMapaLocalizacaoGps.addEventListener("click", usarGpsAtualMapaLocalizacao);
}

const btnMapaLocalizacaoCancelar = document.getElementById("btn-mapa-localizacao-cancelar");
if (btnMapaLocalizacaoCancelar) {
  btnMapaLocalizacaoCancelar.addEventListener("click", () => {
    document.getElementById("modal-mapa-localizacao").classList.add("hidden");
  });
}

const btnMapaLocalizacaoConfirmar = document.getElementById("btn-mapa-localizacao-confirmar");
if (btnMapaLocalizacaoConfirmar) {
  btnMapaLocalizacaoConfirmar.addEventListener("click", () => {
    if (!mapaLocalizacaoCoordsSelecionadas || !mapaLocalizacaoOperacaoAtiva) return;
    const latInput = document.querySelector(`.config-op-lat[data-operacao="${mapaLocalizacaoOperacaoAtiva}"]`);
    const lngInput = document.querySelector(`.config-op-lng[data-operacao="${mapaLocalizacaoOperacaoAtiva}"]`);
    if (latInput) latInput.value = mapaLocalizacaoCoordsSelecionadas.lat.toFixed(6);
    if (lngInput) lngInput.value = mapaLocalizacaoCoordsSelecionadas.lng.toFixed(6);
    document.getElementById("modal-mapa-localizacao").classList.add("hidden");
    showToast('Localização escolhida no mapa. Clique em "Salvar Localização e Horários" para confirmar.', "sucesso");
  });
}

// --- Self-enrollment biométrico (Configurações) ---

function atualizarBotaoCadastroBiometria() {
  const btn = document.getElementById("config-btn-cadastrar-biometria");
  const status = document.getElementById("config-biometria-status");
  if (!btn || !status || !currentUser) return;

  if (currentUser.hasBiometricEnrolled) {
    btn.classList.add("hidden");
    status.textContent = "Biometria facial já cadastrada.";
    status.classList.remove("hidden");
  } else {
    btn.classList.remove("hidden");
    btn.disabled = false;
    status.classList.add("hidden");
  }
}

function abrirCadastroBiometria() {
  const btn = document.getElementById("config-btn-cadastrar-biometria");
  const status = document.getElementById("config-biometria-status");

  CameraUniversal.open("enrollment", {
    usuario: currentUser.nome,
    onCapture: async (result) => {
      if (result.status === "ENROLLED") {
        currentUser.hasBiometricEnrolled = true;
        localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
        await showModal("Biometria cadastrada com sucesso!", { icon: "✅", title: "Biometria cadastrada" });
        atualizarBotaoCadastroBiometria();
      } else if (result.status === "REJECTED_RETRYABLE") {
        showToast(`Qualidade insuficiente. Tentativas restantes: ${result.attemptsRemaining}. Pode capturar novamente.`, "erro");
      } else if (result.status === "TEMPORARILY_BLOCKED") {
        showToast("Muitas tentativas sem sucesso. Procure o RH/Administrador para liberar novas tentativas.", "erro");
        if (status) {
          status.textContent = "Cadastro bloqueado temporariamente. Procure o RH/Administrador.";
          status.classList.remove("hidden");
        }
        if (btn) btn.disabled = true;
      } else {
        showToast("Não foi possível cadastrar a biometria. Tente novamente.", "erro");
      }
    },
    onCancel: (err) => {
      if (err) {
        console.error("Erro ao abrir câmera para cadastro biométrico:", err);
        showToast("Não foi possível acessar a câmera.", "erro");
      }
    }
  });
}

// Oferece a captura biométrica opcional logo após o cadastro de um
// colaborador, reaproveitando o mesmo fluxo do
// self-enrollment de Configurações. Se o colaborador pular, o auto-enroll
// na primeira batida de ponto continua funcionando normalmente.
async function oferecerCadastroBiometriaColaborador(nomeColaborador) {
  if (!API_ONLINE || !nomeColaborador) return;

  const aceitou = await showConfirm(
    `Deseja cadastrar a biometria facial de "${nomeColaborador}" agora? Isso ajuda a validar as futuras marcações de ponto.`,
    { icon: "🧑‍💻", title: "Cadastrar biometria agora?", confirmText: "Cadastrar agora", cancelText: "Pular por enquanto" }
  );
  if (!aceitou) return;

  CameraUniversal.open("enrollment", {
    usuario: nomeColaborador,
    onCapture: async (result) => {
      if (result.status === "ENROLLED") {
        await showModal(`Biometria de "${nomeColaborador}" cadastrada com sucesso!`, { icon: "✅", title: "Biometria cadastrada" });
      } else if (result.status === "REJECTED_RETRYABLE") {
        showToast(`Qualidade insuficiente. Tentativas restantes: ${result.attemptsRemaining}. Pode capturar novamente.`, "erro");
      } else if (result.status === "TEMPORARILY_BLOCKED") {
        showToast("Muitas tentativas sem sucesso. Procure o RH/Administrador para liberar novas tentativas.", "erro");
      } else {
        showToast("Não foi possível cadastrar a biometria. Tente novamente.", "erro");
      }
    },
    onCancel: (err) => {
      if (err) {
        console.error("Erro ao abrir câmera para cadastro biométrico:", err);
        showToast("Não foi possível acessar a câmera.", "erro");
      }
    }
  });
}

// Configurações: Ouvir eventos após o carregamento da página
document.addEventListener("DOMContentLoaded", () => {
  // Alteração do Timeout
  const timeoutSelect = document.getElementById("config-timeout-select");
  if (timeoutSelect) {
    timeoutSelect.addEventListener("change", (e) => {
      const val = parseInt(e.target.value);
      config.sessionTimeout = val;
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
      
      if (val === 0) {
        sessionTimeoutMs = 0;
      } else {
        sessionTimeoutMs = val * 1000;
      }
      resetSessionTimer();
      showToast("Tempo limite de sessão atualizado!", "sucesso");
    });
  }

  // Atalhos de Segurança
  const btnChangePin = document.getElementById("config-btn-change-pin");
  if (btnChangePin) {
    btnChangePin.addEventListener("click", () => {
      const btnTrocarPin = document.getElementById("btn-trocar-pin");
      if (btnTrocarPin) btnTrocarPin.click();
    });
  }

  const btnLogout = document.getElementById("config-btn-logout");
  if (btnLogout) {
    btnLogout.addEventListener("click", () => {
      const btnTrocarUser = document.getElementById("btn-trocar-usuario");
      if (btnTrocarUser) btnTrocarUser.click();
    });
  }

  const btnCadastrarBiometria = document.getElementById("config-btn-cadastrar-biometria");
  if (btnCadastrarBiometria) {
    btnCadastrarBiometria.addEventListener("click", abrirCadastroBiometria);
  }

  // Salvar links do WhatsApp (Owner)
  const btnSaveWa = document.getElementById("config-btn-save-whatsapp");
  if (btnSaveWa) {
    btnSaveWa.addEventListener("click", () => {
      const cacauInputs = document.querySelectorAll(".config-wa-cacau-input");
      
      config.whatsappGrupos = config.whatsappGrupos || {};
      cacauInputs.forEach(input => {
        const loja = input.dataset.loja;
        config.whatsappGrupos[loja] = input.value.trim();
        WHATSAPP_GRUPOS[loja] = input.value.trim();
      });

      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
      showToast("Links de WhatsApp salvos com sucesso!", "sucesso");
    });
  }

  const btnSaveOperacoes = document.getElementById("config-btn-save-operacoes");
  if (btnSaveOperacoes) {
    btnSaveOperacoes.addEventListener("click", async () => {
      const novoGeoloc = {};
      const novoConfig = {};

      document.querySelectorAll(".config-op-lat").forEach(input => {
        const operacao = input.dataset.operacao;
        const lat = parseFloat(input.value) || 0;
        const lngInput = document.querySelector(`.config-op-lng[data-operacao="${operacao}"]`);
        const lng = lngInput ? (parseFloat(lngInput.value) || 0) : 0;
        novoGeoloc[operacao] = { lat, lng };
      });

      document.querySelectorAll(".config-op-abertura").forEach(input => {
        const operacao = input.dataset.operacao;
        const abertura = input.value || "09:00";
        const fechamentoInput = document.querySelector(`.config-op-fechamento[data-operacao="${operacao}"]`);
        const fechamento = fechamentoInput ? (fechamentoInput.value || "22:00") : "22:00";
        novoConfig[operacao] = { abertura, fechamento };
      });

      const semCoordenadas = Object.keys(novoGeoloc).filter(op => novoGeoloc[op].lat === 0 && novoGeoloc[op].lng === 0);

      // O raio da cerca virtual agora é salvo junto (mesmo card).
      const inputRaio = document.getElementById("config-geofence-raio");
      const raio = inputRaio ? parseInt(inputRaio.value) : NaN;
      if (Number.isNaN(raio) || raio < 10 || raio > 500) {
        showToast("Informe um raio de cerca entre 10 e 500 metros.", "erro");
        return;
      }

      btnSaveOperacoes.disabled = true;
      // Persiste no backend (tabela `configuracoes`, cadastro centralizado — vale
      // para todos os dispositivos/colaboradoras, não só para quem salvou), com
      // fallback local se a API estiver offline no momento do salvamento.
      const okGeoloc = await salvarConfigAPI("operacoesGeoloc", JSON.stringify(novoGeoloc));
      const okConfig = await salvarConfigAPI("operacoesConfig", JSON.stringify(novoConfig));
      const okRaio = await salvarConfigAPI("geofenceRaioMetros", raio);
      btnSaveOperacoes.disabled = false;

      Object.assign(LOJAS_GEOLOC, novoGeoloc);
      Object.assign(OPERACOES_CONFIG, novoConfig);
      GEOFENCE_RAIO_METROS = raio;
      config.operacoesGeoloc = novoGeoloc;
      config.operacoesConfig = novoConfig;
      config.geofenceRaioMetros = raio;
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));

      if (okGeoloc && okConfig && okRaio) {
        if (semCoordenadas.length > 0) {
          showToast(`Salvo! Atenção: ${semCoordenadas.join(", ")} ainda ${semCoordenadas.length > 1 ? "estão" : "está"} com coordenadas 0,0 — a cerca virtual vai bloquear a marcação de ponto até isso ser corrigido.`, "erro");
        } else {
          showToast("Localização e horários das operações salvos para todos os dispositivos!", "sucesso");
        }
      } else {
        showToast("Sem conexão com o servidor: salvo apenas neste dispositivo. Salve novamente quando a conexão voltar para valer nas demais colaboradoras.", "erro");
      }
    });
  }

  // Busca do painel (filtra os cards conforme se digita)
  const inputBuscaConfig = document.getElementById("config-busca");
  if (inputBuscaConfig) {
    inputBuscaConfig.addEventListener("input", aplicarFiltroConfiguracoes);
  }

  // Cards recolhíveis do painel (Operações, WhatsApp, Contador)
  document.querySelectorAll(".config-toggle").forEach(botao => {
    botao.addEventListener("click", () => {
      const corpo = document.getElementById(botao.getAttribute("aria-controls"));
      if (!corpo) return;
      const abrindo = corpo.classList.contains("hidden");
      corpo.classList.toggle("hidden", !abrindo);
      botao.setAttribute("aria-expanded", String(abrindo));
      const icone = botao.querySelector(".config-toggle-icon");
      if (icone) icone.style.transform = abrindo ? "rotate(180deg)" : "";
    });
  });

  const btnSaveContador = document.getElementById("config-btn-save-contador");
  if (btnSaveContador) {
    btnSaveContador.addEventListener("click", async () => {
      const inputNome = document.getElementById("config-contador-nome");
      const inputEmail = document.getElementById("config-contador-email");
      const nomeContador = inputNome ? inputNome.value.trim() : "";
      const emailContador = inputEmail ? inputEmail.value.trim() : "";

      if (!emailContador) {
        showToast("Informe ao menos um e-mail do contador.", "erro");
        return;
      }

      btnSaveContador.disabled = true;
      const okNome = await salvarConfigAPI("contadorNome", nomeContador);
      const okEmail = await salvarConfigAPI("contadorEmail", emailContador);
      btnSaveContador.disabled = false;

      config.contadorNome = nomeContador;
      config.contadorEmail = emailContador;
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));

      showToast((okNome && okEmail)
        ? "Dados do contador salvos!"
        : "Sem conexão com o servidor: salvo apenas neste dispositivo. Salve novamente quando a conexão voltar.", (okNome && okEmail) ? "sucesso" : "erro");
    });
  }

  // Exportar Backup JSON
  const btnExport = document.getElementById("config-btn-export");
  if (btnExport) {
    btnExport.addEventListener("click", () => {
      try {
        const backupData = {};
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key === AUTH_TOKEN_KEY) continue; // a sessão não vai para o arquivo
          backupData[key] = localStorage.getItem(key);
        }
        
        const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `backup_hub_operacoes_${new Date().toISOString().slice(0,10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showToast("Backup exportado com sucesso!", "sucesso");
      } catch (e) {
        showToast("Erro ao exportar backup.", "erro");
      }
    });
  }

  // Importar Backup
  const btnImportTrigger = document.getElementById("config-btn-import-trigger");
  const importFile = document.getElementById("config-import-file");
  if (btnImportTrigger && importFile) {
    btnImportTrigger.addEventListener("click", () => importFile.click());
    importFile.addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async (event) => {
        try {
          const imported = JSON.parse(event.target.result);
          
          const confirmar = await showConfirm(
            "Isso substituirá os dados atuais do navegador pelos dados do arquivo. Deseja prosseguir?",
            { title: "Confirmar Importação", icon: "⚠️", confirmBtnText: "Importar", confirmBtnClass: "btn-primary" }
          );
          
          if (!confirmar) return;

          Object.keys(imported).forEach(key => {
            if (key === AUTH_TOKEN_KEY) return;
            localStorage.setItem(key, imported[key]);
          });
          
          showToast("Dados importados! Reiniciando aplicação...", "sucesso");
          setTimeout(() => window.location.reload(), 1500);
        } catch (e) {
          showToast("Arquivo de backup inválido.", "erro");
        }
      };
      reader.readAsText(file);
    });
  }

  // Limpar Tudo (Reset)
  const btnClear = document.getElementById("config-btn-clear");
  if (btnClear) {
    btnClear.addEventListener("click", async () => {
      const confirm1 = await showConfirm(
        "Tem certeza que deseja limpar todos os dados locais deste dispositivo? Isso removerá PINs locais e preferências." + avisoDeNaoEnviados(),
        { title: "Limpeza de Cache Local", icon: "⚠️", confirmBtnText: "Sim, limpar", confirmBtnClass: "btn-danger" }
      );
      if (!confirm1) return;

      const confirm2 = await showConfirm(
        "Esta ação é irreversível no navegador atual. Deseja mesmo continuar?" + avisoDeNaoEnviados(),
        { title: "Atenção: ação crítica", icon: "🔥", confirmBtnText: "Apagar tudo", confirmBtnClass: "btn-danger" }
      );
      if (!confirm2) return;

      localStorage.clear();
      showToast("Dados apagados! Reiniciando...", "sucesso");
      setTimeout(() => window.location.reload(), 1500);
    });
  }

  inicializarNotificacoesListeners();
});

// ==========================================================================
// MÓDULO DE CONTROLE DE PONTO PWA - CLT-COMPLIANT
// ==========================================================================

let pontoDb = null;
let pontoStream = null;
let pontoGpsCoords = null;
let pontoGpsAccuracy = null;
// Operação ativa no Ponto — independente de currentStore (compartilhado com
// NF-e/Inventário) para não recarregar essas telas ao trocar de operação aqui.
let pontoOperacaoAtiva = null;
let pontoGpsWatchId = null;

// Biometria facial
let modelosFaciaisCarregados = false;
let pontoFaceVerificada = false;
let pontoFaceEmbeddingSalvo = null; // null = ainda não checou; false = usuário sem cadastro; number[] = embedding salvo
let pontoFaceDetectInterval = null;
// LOJAS_GEOLOC e OPERACOES_CONFIG estão declarados no topo do arquivo (perto de
// WHATSAPP_GRUPOS), pois carregarConfiguracoes() precisa deles antes deste ponto.

function inicializarPontoDb() {
  if (pontoDb) return;
  pontoDb = new Dexie("PontoEletronicoDB");
  // v1: schema original
  pontoDb.version(1).stores({
    time_records: "id, timestamp, tipo, syncStatus",
    offline_queue: "id, action, timestamp",
    attachments: "id"
  });
  // Schema update: adiciona índice `usuario` em time_records, necessário para
  // .where("usuario").equals(...) usado em atualizarHistoricoPonto e sincronização.
  pontoDb.version(2).stores({
    time_records: "id, timestamp, tipo, syncStatus, usuario",
    offline_queue: "id, action, timestamp",
    attachments: "id"
  });
}

// Código de unidade do cadastro (colaboradores.unidade, ver
// renderizarColaboradores) → nome de operação usado no seletor de Ponto.
// Só lojas Cacau Show têm Ponto neste sistema.
// "all" (Líder/Owner) e códigos não mapeados voltam null de propósito: quem
// não tem uma unidade fixa cai no fallback antigo (loja Cacau Show ativa).
function unidadeCadastroParaOperacaoPonto(codigo) {
  const mapa = {
    "9175": "Marambaia",
    "4304": "Icoaraci"
  };
  return mapa[codigo] || null;
}

function inicializarAbaPonto() {
  inicializarPontoDb();

  // Seletor de operação: pré-seleciona pela Unidade/Loja cadastrada da
  // colaboradora (Configurações → Colaboradores), pra evitar bater ponto
  // marcado na loja errada. Sem unidade fixa (Líder/Owner com "all"), cai na
  // loja Cacau Show ativa. Trocar reinicia o rastreio de GPS para a nova
  // operação.
  const operacaoSelector = document.getElementById("ponto-operacao-selector");
  if (operacaoSelector) {
    const operacaoDaUnidade = currentUser && unidadeCadastroParaOperacaoPonto(currentUser.unidade);
    pontoOperacaoAtiva = operacaoDaUnidade || getLojaNomePorCodigo(currentStore);
    operacaoSelector.value = pontoOperacaoAtiva;
    aplicarCorOperacaoSelect(operacaoSelector);
    operacaoSelector.onchange = (e) => {
      pontoOperacaoAtiva = e.target.value;
      aplicarCorOperacaoSelect(operacaoSelector);
      ativarGPSPonto();
    };
  }

  // Setup listeners
  document.getElementById("btn-ponto-ativar-cam").onclick = ativarCameraPonto;
  
  const btnPontoCadastrar = document.getElementById("btn-ponto-cadastrar-biometria");
  if (btnPontoCadastrar) {
    // O botão usa cor inline com !important, então o estado :disabled do
    // navegador não o "apaga" sozinho — precisamos refletir isso no estilo.
    const desativarBtnCadastrar = () => {
      btnPontoCadastrar.disabled = true;
      btnPontoCadastrar.style.opacity = "0.5";
      btnPontoCadastrar.style.cursor = "not-allowed";
    };
    if (currentUser && currentUser.hasBiometricEnrolled) desativarBtnCadastrar();
    btnPontoCadastrar.onclick = () => {
      CameraUniversal.open("enrollment", {
        usuario: currentUser.nome,
        onCapture: async (result) => {
          if (result.status === "ENROLLED") {
            currentUser.hasBiometricEnrolled = true;
            localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
            await showModal("Biometria cadastrada com sucesso!", { icon: "✅", title: "Biometria cadastrada" });

            // Oculta o banner de biometria pendente, desativa o botão de captura e atualiza a aba de config
            const alertBanner = document.getElementById("ponto-biometria-alert");
            if (alertBanner) alertBanner.classList.add("hidden");
            desativarBtnCadastrar();
            atualizarBotaoCadastroBiometria();
          } else if (result.status === "REJECTED_RETRYABLE") {
            showToast(`Qualidade insuficiente. Tentativas restantes: ${result.attemptsRemaining}. Pode capturar novamente.`, "erro");
          } else if (result.status === "TEMPORARILY_BLOCKED") {
            showToast("Muitas tentativas sem sucesso. Procure o RH/Administrador para liberar novas tentativas.", "erro");
          } else {
            showToast("Não foi possível cadastrar a biometria. Tente novamente.", "erro");
          }
        },
        onCancel: (err) => {
          if (err) {
            console.error("Erro ao abrir câmera para cadastro biométrico:", err);
            showToast("Não foi possível acessar a câmera.", "erro");
          }
        }
      });
    };
  }

  document.getElementById("btn-ponto-entrada").onclick = () => registrarMarcacaoPonto("ENTRADA");
  document.getElementById("btn-ponto-saida-int").onclick = () => registrarMarcacaoPonto("SAIDA_INTERVALO");
  document.getElementById("btn-ponto-retorno-int").onclick = () => registrarMarcacaoPonto("RETORNO_INTERVALO");
  document.getElementById("btn-ponto-saida").onclick = () => registrarMarcacaoPonto("SAIDA");
  
  // Adjustment Form
  document.getElementById("form-ponto-ajuste").onsubmit = enviarSolicitacaoAjuste;
  
  // File input compression display
  const fileInput = document.getElementById("ponto-ajuste-file");
  if (fileInput) {
    fileInput.onchange = (e) => {
      const file = e.target.files[0];
      const filenameLabel = document.getElementById("ponto-ajuste-filename");
      if (file && filenameLabel) {
        filenameLabel.textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
      }
    };
  }

  // PDF report listener
  document.getElementById("btn-ponto-pdf").onclick = exportarEspelhoPontoPDF;
  const btnPontoEmailContador = document.getElementById("btn-ponto-email-contador");
  if (btnPontoEmailContador) btnPontoEmailContador.onclick = enviarFolhaPontoPorEmailContador;

  // Relatório por Operação (Líder de Operações/Owner)
  const relatorioTabs = document.querySelectorAll(".ponto-relatorio-tab");
  if (relatorioTabs.length > 0) {
    relatorioTabs.forEach(tab => {
      tab.onclick = () => {
        relatorioTabs.forEach(t => t.classList.remove("bg-accent-soft", "text-ink", "border-accent"));
        tab.classList.add("bg-accent-soft", "text-ink", "border-accent");
        carregarRelatorioPontoOperacao(tab.dataset.operacao);
      };
    });
  }

  // Start continuous GPS tracking
  ativarGPSPonto();

  // Load history from Dexie & Server
  atualizarHistoricoPonto();

  // Run initial sync worker
  processarFilaOfflinePonto();
  window.addEventListener("online", processarFilaOfflinePonto);

  // Configurar clique do banner de biometria pendente
  const btnCadastrarBanner = document.getElementById("btn-ponto-cadastrar-biometria-banner");
  if (btnCadastrarBanner) {
    btnCadastrarBanner.onclick = () => {
      CameraUniversal.open("enrollment", {
        usuario: currentUser.nome,
        onCapture: async (result) => {
          if (result.status === "ENROLLED") {
            currentUser.hasBiometricEnrolled = true;
            localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
            await showModal("Biometria cadastrada com sucesso!", { icon: "✅", title: "Biometria cadastrada" });
            
            // Oculta o banner de biometria pendente
            const alertBanner = document.getElementById("ponto-biometria-alert");
            if (alertBanner) alertBanner.classList.add("hidden");

            // Atualiza o botão na aba de configurações se necessário
            atualizarBotaoCadastroBiometria();
          } else if (result.status === "REJECTED_RETRYABLE") {
            showToast(`Qualidade insuficiente. Tentativas restantes: ${result.attemptsRemaining}. Pode capturar novamente.`, "erro");
          } else if (result.status === "TEMPORARILY_BLOCKED") {
            showToast("Muitas tentativas sem sucesso. Procure o RH/Administrador para liberar novas tentativas.", "erro");
          } else {
            showToast("Não foi possível cadastrar a biometria. Tente novamente.", "erro");
          }
        },
        onCancel: (err) => {
          if (err) {
            console.error("Erro ao abrir câmera para cadastro biométrico:", err);
            showToast("Não foi possível acessar a câmera.", "erro");
          }
        }
      });
    };
  }

  // Verificar status para exibição do banner
  atualizarStatusBiometriaPonto();
}

async function atualizarStatusBiometriaPonto() {
  const alertBanner = document.getElementById("ponto-biometria-alert");
  if (!alertBanner || !currentUser) return;

  if (currentUser.hasBiometricEnrolled) {
    alertBanner.classList.add("hidden");
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/ponto/biometria/${encodeURIComponent(currentUser.nome)}`);
    const data = await res.json();
    if (data && data.embedding) {
      currentUser.hasBiometricEnrolled = true;
      localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
      alertBanner.classList.add("hidden");
    } else {
      alertBanner.classList.remove("hidden");
    }
  } catch (err) {
    console.error("Erro ao verificar status da biometria no banner:", err);
    if (!currentUser.hasBiometricEnrolled) {
      alertBanner.classList.remove("hidden");
    }
  }
}

function ativarCameraPonto() {
  const video = document.getElementById("ponto-video");
  const placeholder = document.getElementById("ponto-camera-placeholder");
  const btn = document.getElementById("btn-ponto-ativar-cam");
  const overlay = document.getElementById("ponto-face-overlay");

  if (pontoStream) {
    // Desativar
    pararDeteccaoFacial();
    pontoStream.getTracks().forEach(track => track.stop());
    pontoStream = null;
    video.classList.add("hidden");
    placeholder.classList.remove("hidden");
    overlay.classList.add("hidden");
    esconderBannerFacial();
    btn.innerHTML = `<svg class="ico-svg mr-1" aria-hidden="true"><use href="#ico-video"></use></svg> Ativar Câmera`;
    return;
  }

  // Pede resolução ideal 3:4 (retrato) para casar com o viewport vertical do
  // card — sem isso a webcam manda o padrão paisagem e o object-fit:cover
  // crop fica mais agressivo (perde parte do rosto nas laterais).
  navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 720 }, height: { ideal: 960 } } })
    .then(async stream => {
      pontoStream = stream;
      video.srcObject = stream;
      video.classList.remove("hidden");
      placeholder.classList.add("hidden");
      overlay.classList.remove("hidden");
      btn.innerHTML = `<svg class="ico-svg mr-1" aria-hidden="true"><use href="#ico-video-slash"></use></svg> Desativar Câmera`;

      mostrarBannerFacial("buscando", "Carregando reconhecimento facial…");
      await carregarModelosFaciais();
      await verificarBiometriaCadastrada();
      iniciarDeteccaoFacial();
    })
    .catch(err => {
      console.error("Erro ao acessar câmera:", err);
      showToast("Não foi possível acessar a câmera do dispositivo.", "erro");
    });
}

async function carregarModelosFaciais() {
  if (modelosFaciaisCarregados) return;
  // face-api.js-models reorganizou os pesos em subpastas por modelo, quebrando
  // a URL "flat" antiga (404). O repo principal face-api.js ainda serve os
  // mesmos pesos em /weights, todos no mesmo nível — ver camera-universal.js.
  const MODEL_URL = "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@master/weights";
  await Promise.all([
    faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
    faceapi.nets.faceLandmark68TinyNet.loadFromUri(MODEL_URL),
    faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
  ]);
  modelosFaciaisCarregados = true;
}

async function verificarBiometriaCadastrada() {
  try {
    const res = await fetch(`${API_BASE}/ponto/biometria/${encodeURIComponent(currentUser.nome)}`);
    const data = await res.json();
    pontoFaceEmbeddingSalvo = data.embedding || false;
  } catch (err) {
    console.error("Erro ao checar biometria cadastrada:", err);
    pontoFaceEmbeddingSalvo = false;
  }
}

function mostrarBannerFacial(estado, texto) {
  const banner = document.getElementById("ponto-face-banner");
  const icone = document.getElementById("ponto-face-banner-icon");
  const textoEl = document.getElementById("ponto-face-banner-texto");
  const estilos = {
    buscando: { cls: "bg-surface-1 border-subtle text-ink", icon: "fa-camera" },
    sucesso: { cls: "bg-success-soft border-success text-success", icon: "fa-circle-check" },
    erro: { cls: "bg-danger-soft border-danger text-danger", icon: "fa-triangle-exclamation" },
  };
  const estilo = estilos[estado] || estilos.buscando;
  banner.className = `w-full mb-4 p-2.5 rounded-xl border text-xs font-bold text-center transition ${estilo.cls}`;
  const _u = icone.querySelector("use"); if (_u) _u.setAttribute("href", `#ico-${estilo.icon.replace(/^fa-/, "")}`);
  textoEl.textContent = texto;
  banner.classList.remove("hidden");
}

function esconderBannerFacial() {
  document.getElementById("ponto-face-banner").classList.add("hidden");
}

function iniciarDeteccaoFacial() {
  pararDeteccaoFacial();

  mostrarBannerFacial("buscando", pontoFaceEmbeddingSalvo === false
    ? "Coleta de padrão biométrico inicial"
    : "Posicione o rosto para reconhecimento");

  const video = document.getElementById("ponto-video");
  pontoFaceDetectInterval = setInterval(async () => {
    if (!pontoStream) return;

    const deteccao = await faceapi
      .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions())
      .withFaceLandmarks(true)
      .withFaceDescriptor();

    if (!deteccao || deteccao.detection.score < FACE_DETECTION_MIN_CONFIDENCE) return;

    const descriptor = Array.from(deteccao.descriptor);

    if (pontoFaceEmbeddingSalvo === false) {
      // Enrollment: primeiro cadastro do rosto desta pessoa
      clearInterval(pontoFaceDetectInterval);
      pontoFaceDetectInterval = null;
      try {
        const res = await fetch(`${API_BASE}/ponto/biometria`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usuario: currentUser.nome, embedding: descriptor, detectionScore: deteccao.detection.score })
        });
        if (res.status === 401 || res.status === 403) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        if (data.status === "ENROLLED") {
          pontoFaceEmbeddingSalvo = descriptor;
          pontoFaceVerificada = true;
          mostrarBannerFacial("sucesso", "Rosto reconhecido");
          await showModal("Biometria cadastrada com sucesso", { icon: "✅", title: "Biometria cadastrada" });
        } else if (data.status === "TEMPORARILY_BLOCKED") {
          pontoFaceVerificada = false;
          mostrarBannerFacial("erro", "Cadastro bloqueado temporariamente");
          showToast("Muitas tentativas sem sucesso. Procure o RH/Administrador para liberar novas tentativas.", "erro");
          // loop não reiniciado: tentar de novo é inútil durante o bloqueio de 24h
        } else {
          // REJECTED_RETRYABLE (ou status inesperado): qualidade insuficiente, libera nova tentativa
          pontoFaceVerificada = false;
          mostrarBannerFacial("erro", "Qualidade insuficiente, tente novamente");
          showToast(`Qualidade insuficiente. Tentativas restantes: ${data.attemptsRemaining}. Pode capturar novamente.`, "erro");
          iniciarDeteccaoFacial();
        }
      } catch (err) {
        console.error("Erro ao salvar biometria:", err);
        showToast("Não foi possível salvar a biometria facial. Tente novamente.", "erro");
        iniciarDeteccaoFacial();
      }
      return;
    }

    // Verificação: compara o rosto ao vivo com o embedding já cadastrado
    const distancia = faceapi.euclideanDistance(descriptor, pontoFaceEmbeddingSalvo);
    if (distancia < FACE_MATCH_MAX_DISTANCE) {
      pontoFaceVerificada = true;
      mostrarBannerFacial("sucesso", "Rosto reconhecido");
    } else {
      pontoFaceVerificada = false;
      mostrarBannerFacial("erro", "Rosto não reconhecido");
    }
  }, 400);
}

function pararDeteccaoFacial() {
  if (pontoFaceDetectInterval) {
    clearInterval(pontoFaceDetectInterval);
    pontoFaceDetectInterval = null;
  }
  pontoFaceVerificada = false;
}

function ativarGPSPonto() {
  const gpsStatus = document.getElementById("ponto-gps-status");
  const gpsCoords = document.getElementById("ponto-gps-coords");
  const gpsAcc = document.getElementById("ponto-gps-accuracy");
  const gpsDist = document.getElementById("ponto-gps-distance");

  if (!navigator.geolocation) {
    gpsStatus.innerHTML = `<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-xmark"></use></svg> Insuportável`;
    return;
  }

  // Reinicia o rastreio ao trocar de operação, em vez de acumular watchers.
  if (pontoGpsWatchId !== null) {
    navigator.geolocation.clearWatch(pontoGpsWatchId);
  }

  pontoGpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      pontoGpsCoords = pos.coords;
      pontoGpsAccuracy = pos.coords.accuracy;

      gpsCoords.textContent = `Coordenadas: ${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)}`;
      gpsAcc.textContent = `Precisão: ${pos.coords.accuracy.toFixed(1)}m`;

      // Check distance to active operation
      const storeName = pontoOperacaoAtiva || getLojaNomePorCodigo(currentStore);
      const storeLoc = LOJAS_GEOLOC[storeName] || LOJAS_GEOLOC["Marambaia"];
      const dist = calcularDistanciaHaversine(pos.coords.latitude, pos.coords.longitude, storeLoc.lat, storeLoc.lng);

      gpsDist.textContent = `Distância da Operação: ${dist.toFixed(1)}m`;

      // Verificação de GPS/geofencing desativada: status é apenas informativo,
      // não bloqueia a marcação de ponto.
      gpsStatus.className = "text-success font-black";
      gpsStatus.innerHTML = `<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-check"></use></svg> OK`;
    },
    (err) => {
      console.warn("Erro ao obter GPS:", err);
      gpsStatus.innerHTML = `<svg class="ico-svg" aria-hidden="true"><use href="#ico-circle-xmark"></use></svg> Erro`;
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

function calcularDistanciaHaversine(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // Earth radius in meters
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const deltaPhi = (lat2 - lat1) * Math.PI / 180;
  const deltaLambda = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(deltaPhi/2) * Math.sin(deltaPhi/2) +
            Math.cos(phi1) * Math.cos(phi2) *
            Math.sin(deltaLambda/2) * Math.sin(deltaLambda/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

  return R * c; // in meters
}

// Recorta o frame do vídeo pro aspect-ratio 3:4 (retrato) igual ao que o
// object-fit:cover já faz na tela — sem isso a foto salva vinha na orientação
// nativa da webcam (geralmente paisagem), mesmo com o quadro exibido em pé.
function capturarFrameRetrato(video, canvas, aspectAlvo = 3 / 4) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  let sx = 0, sy = 0, sw = vw, sh = vh;
  const aspectAtual = vw / vh;
  if (aspectAtual > aspectAlvo) {
    // Vídeo mais largo que o alvo: corta as laterais.
    sw = vh * aspectAlvo;
    sx = (vw - sw) / 2;
  } else if (aspectAtual < aspectAlvo) {
    // Vídeo mais alto/estreito que o alvo: corta topo/base.
    sh = vw / aspectAlvo;
    sy = (vh - sh) / 2;
  }

  const targetWidth = 480;
  canvas.width = targetWidth;
  canvas.height = Math.round(targetWidth / aspectAlvo);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  // WebP q0.85 (fallback JPEG); mantém os 480px de largura da captura.
  return UploadUtils.canvasToDataUrl(canvas, 0.85);
}

// Sequência esperada de marcações no dia: ENTRADA -> SAIDA_INTERVALO -> RETORNO_INTERVALO -> SAIDA -> (novo dia) ENTRADA
const PONTO_PROXIMO_TIPO_ESPERADO = {
  null: "ENTRADA",
  ENTRADA: "SAIDA_INTERVALO",
  SAIDA_INTERVALO: "RETORNO_INTERVALO",
  RETORNO_INTERVALO: "SAIDA",
  SAIDA: "ENTRADA" // dia fechado; próxima marcação é a entrada do novo dia
};

const PONTO_TIPO_LABEL = {
  ENTRADA: "Entrada",
  SAIDA_INTERVALO: "Saída para intervalo",
  RETORNO_INTERVALO: "Retorno do intervalo",
  SAIDA: "Saída"
};

// Retorna o último tipo de marcação já registrado hoje (fuso local), ou null se nenhum.
async function obterUltimoTipoHoje() {
  const hojeStr = pontoDataLocal(new Date().toISOString());
  const registrosHoje = await pontoDb.time_records
    .filter(r => r.usuario === currentUser.nome && pontoDataLocal(r.timestamp) === hojeStr)
    .toArray();
  if (registrosHoje.length === 0) return null;
  registrosHoje.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  return registrosHoje[registrosHoje.length - 1].tipo;
}

let pontoMarcacaoEmAndamento = false;

async function registrarMarcacaoPonto(tipo) {
  if (pontoMarcacaoEmAndamento) return;

  const storeName = pontoOperacaoAtiva || getLojaNomePorCodigo(currentStore);

  // Verificação de GPS/geofencing desativada para todos os usuários
  // (operadores, líderes de operação e administradores): a localização,
  // quando disponível, é apenas registrada para fins de auditoria e não
  // bloqueia mais a marcação de ponto.

  // Biometria facial: obrigatória sempre que a câmera está ativa
  if (pontoStream && !pontoFaceVerificada) {
    showToast("Reconhecimento facial pendente. Posicione o rosto na câmera.", "erro");
    return;
  }

  pontoMarcacaoEmAndamento = true;
  const botoesPonto = ["btn-ponto-entrada", "btn-ponto-saida-int", "btn-ponto-retorno-int", "btn-ponto-saida"]
    .map(id => document.getElementById(id))
    .filter(Boolean);
  botoesPonto.forEach(btn => { btn.disabled = true; btn.classList.add("opacity-50", "pointer-events-none"); });

  try {
    // Validação de sequência: impede pular etapas (ex.: Saída sem Entrada, Entrada em duplicidade)
    const ultimoTipo = await obterUltimoTipoHoje();
    const esperado = PONTO_PROXIMO_TIPO_ESPERADO[ultimoTipo];
    if (tipo !== esperado) {
      const labelEsperado = PONTO_TIPO_LABEL[esperado] || esperado;
      showToast(`Marcação fora de ordem. A próxima marcação esperada é: ${labelEsperado}.`, "erro");
      return;
    }

    // Photo Capture
    let photoBase64 = null;
    const video = document.getElementById("ponto-video");
    const canvas = document.getElementById("ponto-canvas");

    if (pontoStream && video && canvas) {
      photoBase64 = capturarFrameRetrato(video, canvas);
      if (!photoBase64) {
        showToast("A foto de identificação facial é obrigatória para bater ponto.", "erro");
        return;
      }
    } else {
      showToast("A foto de identificação facial é obrigatória para bater ponto.", "erro");
      return;
    }

    // Chained Integrity Hash SHA-256
    const lastRecord = await pontoDb.time_records.orderBy("timestamp").last();
    const prevHash = lastRecord ? lastRecord.hash : "0000000000000000000000000000000000000000000000000000000000000000";
    const timestamp = new Date().toISOString();
    const rawString = `${currentUser.nome}_${timestamp}_${tipo}_${pontoGpsCoords?.latitude ?? ""}_${pontoGpsCoords?.longitude ?? ""}_${prevHash}`;
    const currentHash = await calcularHashSha256(rawString);

    const newRecord = {
      id: `${currentUser.nome}_${Date.now()}`,
      usuario: currentUser.nome,
      timestamp,
      tipo,
      operacao: storeName,
      gps: pontoGpsCoords ? `${pontoGpsCoords.latitude.toFixed(5)},${pontoGpsCoords.longitude.toFixed(5)}` : null,
      accuracy: pontoGpsAccuracy,
      photo: photoBase64,
      hash: currentHash,
      syncStatus: "PENDING"
    };

    await pontoDb.time_records.put(newRecord);
    await pontoDb.offline_queue.put({
      id: newRecord.id,
      action: "SYNC_PUNCH",
      timestamp: Date.now()
    });

    showToast("Ponto registrado localmente com sucesso!", "sucesso");

    // Recalculate daily worked segments
    atualizarHistoricoPonto();
    processarFilaOfflinePonto();
  } catch (err) {
    console.error("Erro ao registrar marcação de ponto:", err);
    showToast("Não foi possível registrar o ponto. Tente novamente.", "erro");
  } finally {
    pontoMarcacaoEmAndamento = false;
    botoesPonto.forEach(btn => { btn.disabled = false; btn.classList.remove("opacity-50", "pointer-events-none"); });
  }
}

async function calcularHashSha256(str) {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function processarFilaOfflinePonto() {
  if (!navigator.onLine) {
    document.getElementById("ponto-offline-badge").classList.remove("hidden");
    return;
  }

  if (!currentUser || sessaoRecusada) return;
  inicializarPontoDb();
  const pendingItems = await pontoDb.time_records.where("syncStatus").equals("PENDING").toArray();
  if (pendingItems.length === 0) {
    document.getElementById("ponto-offline-badge").classList.add("hidden");
    return;
  }

  document.getElementById("ponto-offline-badge").classList.remove("hidden");

  // Send batch to server
  fetch(`${API_BASE}/ponto/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ records: pendingItems })
  })
  .then(res => res.json())
  .then(async (data) => {
    if (data.success) {
      for (const item of pendingItems) {
        await pontoDb.time_records.update(item.id, { syncStatus: "SYNCED" });
      }
      await pontoDb.offline_queue.clear();
      document.getElementById("ponto-offline-badge").classList.add("hidden");
      showToast("Fila de pontos offline sincronizada!", "sucesso");
      atualizarHistoricoPonto();
    }
  })
  .catch(err => {
    console.error("Erro na sincronização de ponto:", err);
  });
}

async function enviarSolicitacaoAjuste(e) {
  e.preventDefault();
  
  const data = document.getElementById("ponto-ajuste-data").value;
  const tipo = document.getElementById("ponto-ajuste-tipo").value;
  const motivo = document.getElementById("ponto-ajuste-motivo").value;
  const fileInput = document.getElementById("ponto-ajuste-file");
  
  let comprovanteBase64 = null;

  if (fileInput.files.length > 0) {
    const file = fileInput.files[0];
    comprovanteBase64 = await comprimirImagemClientSide(file);
  }

  const payload = {
    id: `${currentUser.nome}_ajuste_${Date.now()}`,
    usuario: currentUser.nome,
    data,
    tipo,
    motivo,
    comprovante: comprovanteBase64
  };

  fetch(`${API_BASE}/ponto/ajuste`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
  .then(res => res.json())
  .then(data => {
    if (data.success) {
      showToast("Solicitação de ajuste enviada com sucesso!", "sucesso");
      document.getElementById("form-ponto-ajuste").reset();
      document.getElementById("ponto-ajuste-filename").textContent = "Nenhum arquivo selecionado";
      atualizarHistoricoPonto();
    } else {
      showToast("Erro ao enviar solicitação.", "erro");
    }
  })
  .catch(err => {
    console.error(err);
    showToast("Erro de conexão ao enviar ajuste.", "erro");
  });
}

// Comprovante de ajuste de ponto: WebP via UploadUtils (preset "documento").
// Se falhar, cai no arquivo original lido como data URL (o servidor valida).
async function comprimirImagemClientSide(file) {
  try {
    const r = await UploadUtils.prepareUploadDataUrl(file, "documento");
    return r.dataUrl;
  } catch (err) {
    console.warn("Compressão do comprovante falhou, enviando original:", err);
    return UploadUtils.blobToDataUrl(file);
  }
}

async function atualizarHistoricoPonto() {
  if (!currentUser) return;
  inicializarPontoDb();
  
  // Get local records from Dexie
  const localRecords = await pontoDb.time_records.where("usuario").equals(currentUser.nome).toArray();
  
  // Parse and display
  renderizarTabelaPonto(localRecords);

  // Fetch server records if online to update Dexie
  if (navigator.onLine) {
    fetch(`${API_BASE}/ponto/historico?usuario=${encodeURIComponent(currentUser.nome)}`)
      .then(res => res.json())
      .then(async (data) => {
        if (data && data.registros) {
          // Merge to Dexie
          for (const sRec of data.registros) {
            sRec.syncStatus = "SYNCED";
            await pontoDb.time_records.put(sRec);
          }
          const updatedLocal = await pontoDb.time_records.where("usuario").equals(currentUser.nome).toArray();
          renderizarTabelaPonto(updatedLocal);
        }
      })
      .catch(err => console.warn("Erro ao buscar histórico de ponto do servidor:", err));
  }
}

// Converte um timestamp ISO para a data local (fuso do dispositivo, YYYY-MM-DD).
// Usar timestamp.split("T")[0] agrupa pela data em UTC, o que faz marcações
// feitas à noite (horário do Brasil, UTC-3) "virarem" o dia seguinte errado.
function pontoDataLocal(timestampIso) {
  const dt = new Date(timestampIso);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function renderizarTabelaPonto(records) {
  const tbody = document.getElementById("ponto-historico-tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  // Group records by date (YYYY-MM-DD, fuso local)
  const grouped = {};
  records.forEach(r => {
    const dStr = pontoDataLocal(r.timestamp);
    if (!grouped[dStr]) grouped[dStr] = {};
    grouped[dStr][r.tipo] = r.timestamp;
  });

  const dates = Object.keys(grouped).sort((a, b) => b.localeCompare(a));

  let totalWorkedMsToday = 0;
  const dTodayStr = pontoDataLocal(new Date().toISOString());

  dates.forEach(d => {
    const day = grouped[d];
    const ent = day["ENTRADA"] ? new Date(day["ENTRADA"]) : null;
    const sInt = day["SAIDA_INTERVALO"] ? new Date(day["SAIDA_INTERVALO"]) : null;
    const rInt = day["RETORNO_INTERVALO"] ? new Date(day["RETORNO_INTERVALO"]) : null;
    const sai = day["SAIDA"] ? new Date(day["SAIDA"]) : null;

    let workedMs = 0;
    if (ent && sInt) workedMs += (sInt - ent);
    if (rInt && sai) workedMs += (sai - rInt);
    else if (rInt && !sai && d === dTodayStr) {
      workedMs += (new Date() - rInt);
    } else if (ent && !sInt && d === dTodayStr) {
      workedMs += (new Date() - ent);
    }

    if (d === dTodayStr) {
      totalWorkedMsToday = workedMs;
    }

    const tHours = Math.floor(workedMs / 3600000);
    const tMins = Math.floor((workedMs % 3600000) / 60000);
    const saldoText = `${tHours.toString().padStart(2, '0')}:${tMins.toString().padStart(2, '0')}`;

    const tr = document.createElement("tr");
    tr.className = "hover:bg-surface-hover transition-all border-b border-subtle";
    tr.innerHTML = `
      <td class="py-3 px-4 font-mono font-bold">${formatDate(new Date(d + "T12:00:00"))}</td>
      <td class="py-3 px-4 text-center font-semibold">${ent ? formatTime(ent) : "-"}</td>
      <td class="py-3 px-4 text-center text-ink-muted">${sInt ? formatTime(sInt) : "-"}</td>
      <td class="py-3 px-4 text-center text-ink-muted">${rInt ? formatTime(rInt) : "-"}</td>
      <td class="py-3 px-4 text-center font-semibold">${sai ? formatTime(sai) : "-"}</td>
      <td class="py-3 px-4 text-center font-mono font-bold ${workedMs > 28800000 ? 'text-success' : 'text-ink-muted'}">${saldoText}</td>
    `;
    tbody.appendChild(tr);
  });

  // Update real time metrics
  const hToday = Math.floor(totalWorkedMsToday / 3600000);
  const mToday = Math.floor((totalWorkedMsToday % 3600000) / 60000);
  document.getElementById("ponto-balance-today").textContent = `${hToday}h ${mToday}m`;
  
  const pct = Math.min(100, (totalWorkedMsToday / 28800000) * 100);
  const bar = document.getElementById("ponto-balance-progress");
  if (bar) {
    bar.style.width = `${pct}%`;
    if (pct >= 100) bar.className = "bg-success-soft h-3.5 rounded-full transition-all duration-500";
    else bar.className = "bg-accent-soft h-3.5 rounded-full transition-all duration-500";
  }

  // CLT 2h overtime limit check
  const alertClt = document.getElementById("ponto-clt-alert");
  if (alertClt) {
    if (totalWorkedMsToday >= 36000000) { // 10 hours total (8h + 2h extras)
      alertClt.classList.remove("hidden");
    } else {
      alertClt.classList.add("hidden");
    }
  }
}

function formatTime(date) {
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

// ==========================================================================
// IMPORTAÇÃO DE METAS DIÁRIAS (XLSX) — alimenta o Meta Hora a Hora
// ==========================================================================
// Lê a planilha de exportação de metas da loja (coluna "$ Meta Total" por
// dia) e importa em lote via POST /api/metas-lojas/importar. A função existia
// só como chamada solta em DOMContentLoaded (nunca foi implementada) — o
// input de arquivo em #metas-xlsx-file ficava sem nenhum listener.
function inicializarMetasImportTab() {
  const inputArquivo = document.getElementById("metas-xlsx-file");
  const seletorLoja = document.getElementById("metas-loja-selector");
  const infoEl = document.getElementById("metas-import-info");
  if (!inputArquivo) return;

  inputArquivo.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const codigoLoja = seletorLoja ? seletorLoja.value : "9175";
    processarMetasXLSX(file, codigoLoja, infoEl);
    inputArquivo.value = "";
  });
}

function processarMetasXLSX(file, codigoLoja, infoEl) {
  const loja = getLojaNomePorCodigo(codigoLoja);

  const mostrarInfo = (texto) => {
    if (!infoEl) return;
    infoEl.textContent = texto;
    infoEl.classList.remove("hidden");
  };

  mostrarInfo("Lendo planilha...");

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const data = new Uint8Array(e.target.result);
      const workbook = XLSX.read(data, { type: "array", cellDates: true });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1 });

      let headerRowIndex = -1;
      let headers = [];
      for (let r = 0; r < Math.min(10, rawRows.length); r++) {
        const row = rawRows[r] || [];
        const temColunaMeta = row.some(v => typeof v === "string" && v.toLowerCase().replace(/\s+/g, " ").includes("meta total"));
        if (temColunaMeta) {
          headerRowIndex = r;
          headers = row;
          break;
        }
      }
      if (headerRowIndex === -1) {
        mostrarInfo('Não encontramos a coluna "$ Meta Total" nessa planilha. Confira o arquivo exportado.');
        return;
      }

      const colMap = {};
      headers.forEach((h, idx) => {
        if (h) colMap[h.toString().trim().toLowerCase()] = idx;
      });
      const indiceCol = (candidatos) => {
        for (const nome of candidatos) {
          const idx = colMap[nome];
          if (idx !== undefined) return idx;
        }
        return -1;
      };
      const idxData = indiceCol(["data", "dia", "data referência"]);
      const idxMeta = indiceCol(["$ meta total", "meta total", "valor meta"]);

      if (idxData === -1 || idxMeta === -1) {
        mostrarInfo('Não encontramos as colunas de Data e "$ Meta Total" nessa planilha.');
        return;
      }

      const paraDataISO = (valor) => {
        if (valor instanceof Date && !isNaN(valor)) {
          const ano = valor.getFullYear();
          const mes = String(valor.getMonth() + 1).padStart(2, "0");
          const dia = String(valor.getDate()).padStart(2, "0");
          return `${ano}-${mes}-${dia}`;
        }
        if (typeof valor === "string") {
          const m = valor.trim().match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
          if (m) {
            const [, d, mo, a] = m;
            const ano = a.length === 2 ? `20${a}` : a;
            return `${ano}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
          }
        }
        return null;
      };

      const linhas = [];
      for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
        const row = rawRows[r];
        if (!row || row.length === 0) continue;

        const dataISO = paraDataISO(row[idxData]);
        if (!dataISO) continue; // pula linhas de total/rodapé sem data válida

        const valorBruto = row[idxMeta];
        const valor = typeof valorBruto === "number" ? valorBruto : parseFloat(String(valorBruto || "0").replace(/[^\d,.-]/g, "").replace(",", "."));
        if (isNaN(valor)) continue;

        linhas.push({ data: dataISO, valor, origem: "diaria" });
      }

      if (linhas.length === 0) {
        mostrarInfo("Nenhuma linha com data e meta válidas foi encontrada nessa planilha.");
        return;
      }

      mostrarInfo(`Importando ${linhas.length} dia(s) de meta para ${loja}...`);

      const res = await fetch(`${API_BASE}/metas-lojas/importar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ loja, linhas })
      });
      const resultado = await res.json();
      if (!res.ok || resultado.error) throw new Error(resultado.error || `HTTP ${res.status}`);

      mostrarInfo(`${resultado.count} dia(s) de meta importados para ${loja}.`);
      showToast(`Metas diárias importadas para ${loja}!`, "sucesso");

      if (metaOperacaoAtiva === loja && typeof carregarMetaHoraHora === "function") {
        carregarMetaHoraHora();
      }
    } catch (err) {
      console.error("Erro ao importar metas diárias:", err);
      mostrarInfo("Erro ao importar a planilha: " + err.message);
      showToast("Erro ao importar metas diárias.", "erro");
    }
  };
  reader.readAsArrayBuffer(file);
}

function inicializarMetaHoraHora() {
  const selector = document.getElementById("meta-operacao-selector");

  // consultora só tem uma loja — a dela, currentUser.unidade — e não vê o
  // seletor na tela "Hoje". Usar currentStore aqui (contexto do seletor de
  // Inventário/NF-e, uma tela totalmente à parte) faria "Hoje" mostrar a
  // meta de qualquer loja que por acaso esteja selecionada lá, não a da
  // própria colaboradora. Líder/Owner continuam pelo seletor, porque
  // acompanham várias lojas e o currentUser.unidade delas é "all".
  const lojaPropria = currentUser && currentUser.role === "consultora" && currentUser.unidade
    ? getLojaNomePorCodigo(currentUser.unidade)
    : null;

  if (lojaPropria) {
    metaOperacaoAtiva = lojaPropria;
    if (selector) {
      selector.value = metaOperacaoAtiva;
      aplicarCorOperacaoSelect(selector);
      selector.onchange = null; // consultora não troca de loja aqui
    }
  } else if (selector) {
    metaOperacaoAtiva = getLojaNomePorCodigo(currentStore);
    selector.value = metaOperacaoAtiva;
    aplicarCorOperacaoSelect(selector);
    selector.onchange = (e) => {
      metaOperacaoAtiva = e.target.value;
      aplicarCorOperacaoSelect(selector);
      carregarMetaHoraHora();
    };
  }

  carregarMetaHoraHora();
}

async function confirmarIntervaloMeta(horaSlot, valor) {
  try {
    const res = await fetch(`${API_BASE}/vendas/registrar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operacao: metaOperacaoAtiva,
        usuario: currentUser.nome,
        data: dataHojeStr(),
        horaSlot,
        valor
      })
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "Falha ao confirmar intervalo");

    showToast(`Intervalo ${horaSlot} confirmado!`, "sucesso");
    carregarMetaHoraHora();
  } catch (err) {
    console.error("Erro ao confirmar intervalo do Meta Hora a Hora:", err);
    showToast(err.message || "Erro ao confirmar. Tente novamente.", "erro");
  }
}

// Salva uma linha de meta diária, com uma segunda tentativa antes de desistir
// — em rede móvel uma única falha passageira não pode virar "Erro ao salvar
// a meta" pro Líder de Operações, que só tem essa tela pra corrigir a meta
// de cada loja no dia.
async function salvarMetaLojaComRetry(loja, data, valor) {
  const payload = JSON.stringify({ loja, linhas: [{ data, valor, origem: "manual" }] });
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      const res = await fetch(`${API_BASE}/metas-lojas/importar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload
      });
      if (res.ok) return true;
    } catch (err) {
      if (tentativa === 1) console.error("Erro ao salvar meta diária:", err);
    }
  }
  return false;
}

// Meta já lançada (planilha ou manual): permite que Líder de Operações/Owner
// a corrija.
function prepararEdicaoMeta(loja, data, valorAtual) {
  const btnEditar = document.getElementById("btn-meta-editar");
  const box = document.getElementById("meta-editar-box");
  const input = document.getElementById("meta-editar-valor");
  const btnSalvar = document.getElementById("btn-meta-editar-salvar");
  const btnCancelar = document.getElementById("btn-meta-editar-cancelar");
  if (!btnEditar || !box || !input || !btnSalvar || !btnCancelar) return;

  const podeEditar = currentUser &&
    (currentUser.role === "owner" || currentUser.role === "consultora_dashboard");
  btnEditar.classList.toggle("hidden", !podeEditar);
  box.classList.add("hidden");
  if (!podeEditar) return;

  btnEditar.onclick = () => {
    input.value = valorAtual;
    box.classList.remove("hidden");
    input.focus();
  };
  btnCancelar.onclick = () => box.classList.add("hidden");
  btnSalvar.onclick = async () => {
    const valor = parseFloat(input.value);
    if (Number.isNaN(valor) || valor <= 0) {
      showToast("Informe um valor de meta válido.", "erro");
      return;
    }
    const salvo = await salvarMetaLojaComRetry(loja, data, valor);
    if (salvo) {
      showToast("Meta de hoje atualizada!", "sucesso");
      box.classList.add("hidden");
      carregarMetaHoraHora();
    } else {
      showToast("Erro ao salvar a meta. Tente novamente.", "erro");
    }
  };
}

async function carregarMetaHoraHora() {
  if (!metaOperacaoAtiva) return;

  const hoje = dataHojeStr();
  const avisoEl = document.getElementById("meta-sem-dados-aviso");
  const conteudoEl = document.getElementById("meta-conteudo-dia");

  const metaHoje = await buscarMetaDiaLoja(metaOperacaoAtiva, hoje);

  // Só valem metas do próprio dia: 'diaria' vem da planilha e 'manual' foi
  // digitada pelo Líder de Operações. 'mensal' (total do mês inteiro, sem
  // detalhamento por dia) ou ausência de dado não alimentam a tela.
  const METAS_VALIDAS = ["diaria", "manual"];
  if (!metaHoje || !METAS_VALIDAS.includes(metaHoje.origem)) {
    if (avisoEl) avisoEl.classList.remove("hidden");
    if (conteudoEl) conteudoEl.classList.add("hidden");
    atualizarPainelHoje(null);
    return;
  }
  if (avisoEl) avisoEl.classList.add("hidden");
  if (conteudoEl) conteudoEl.classList.remove("hidden");

  const metaDiaria = metaHoje.valor || 0;
  prepararEdicaoMeta(metaOperacaoAtiva, hoje, metaDiaria);
  const cfg = OPERACOES_CONFIG[metaOperacaoAtiva] || { abertura: "09:00", fechamento: "22:00" };
  const aberturaMin = minutosDoDiaPorHora(cfg.abertura);
  const fechamentoMin = minutosDoDiaPorHora(cfg.fechamento);

  // Checkpoints: o primeiro sempre 1h depois da abertura, um por hora até o fechamento.
  const checkpoints = [];
  for (let slot = aberturaMin + 60; slot <= fechamentoMin; slot += 60) {
    checkpoints.push(slot);
  }

  // Algoritmo de Desagregação Ponderada de Metas (Curva de Pareto + Sazonalidade Semanal)
  //
  // Regra observada no fluxo da loja: os últimos 20% do período de abertura
  // respondem por 80% da venda do dia. Em vez de uma tabela fixa por hora do
  // relógio (que não fazia sentido igual pra lojas com horários diferentes),
  // o peso agora é uma densidade em degrau sobre a POSIÇÃO RELATIVA do slot
  // dentro da janela abertura→fechamento: 0.25/unidade de tempo nos primeiros
  // 80% do período, 4.0/unidade nos 20% finais (proporção 4:1 que reproduz o
  // 80/20 quando integrada nos dois trechos).
  const PARETO_CORTE_TEMPO = 0.8;  // 80% do tempo de operação...
  const PARETO_CORTE_VENDA = 0.2;  // ...responde só por 20% da venda do dia

  const obterPesoHoraMeta = (slotMin, diaSemana) => {
    const duracaoTotal = fechamentoMin - aberturaMin;
    const posicao = duracaoTotal > 0
      ? Math.min(1, Math.max(0, (slotMin - aberturaMin) / duracaoTotal))
      : 0;
    const pesoBase = posicao < PARETO_CORTE_TEMPO
      ? PARETO_CORTE_VENDA / PARETO_CORTE_TEMPO
      : (1 - PARETO_CORTE_VENDA) / (1 - PARETO_CORTE_TEMPO);
    const diasPico = ["Sexta-feira", "Sábado", "Domingo"];
    const fatorSazonalidade = diasPico.includes(diaSemana) ? 1.6 : 1.0;
    return pesoBase * fatorSazonalidade;
  };

  const calcularMetaProporcionalSlot = (slotMin, meta, checks, diaSemana) => {
    if (meta <= 0 || checks.length === 0) return 0;
    const pesosDia = checks.map(s => obterPesoHoraMeta(s, diaSemana));
    const somaPesos = pesosDia.reduce((a, b) => a + b, 0);
    if (somaPesos <= 0) return meta / checks.length;
    const pesoSlot = obterPesoHoraMeta(slotMin, diaSemana);
    return (pesoSlot / somaPesos) * meta;
  };

  const diaSemanaHoje = nomeDiaSemanaPorData(hoje);

  // Meta de amanhã, para preparação
  const metaAmanha = await buscarMetaDiaLoja(metaOperacaoAtiva, amanhaStr(hoje));
  const amanhaCard = document.getElementById("meta-amanha-card");
  if (amanhaCard) {
    if (metaAmanha && METAS_VALIDAS.includes(metaAmanha.origem)) {
      amanhaCard.classList.remove("hidden");
      document.getElementById("meta-amanha-valor").textContent = formatBRL(metaAmanha.valor);
    } else {
      amanhaCard.classList.add("hidden");
    }
  }

  let vendas = [];
  try {
    const res = await fetch(`${API_BASE}/vendas/hoje?operacao=${encodeURIComponent(metaOperacaoAtiva)}&data=${encodeURIComponent(hoje)}`);
    const data = await res.json();
    vendas = (data && data.vendas) || [];
  } catch (err) {
    console.error("Erro ao carregar check-ins do dia:", err);
  }
  const vendasPorSlot = {};
  vendas.forEach(v => { vendasPorSlot[v.horaSlot] = v; });

  // O valor digitado em cada intervalo é o TOTAL acumulado de vendas do dia
  // até aquele horário (não o valor vendido só naquela hora) — por isso o
  // total do dia é o valor do intervalo mais recente confirmado, nunca a
  // soma de todos os intervalos (o que multiplicaria a mesma venda várias vezes).
  const vendasOrdenadas = [...vendas].sort(
    (a, b) => minutosDoDiaPorHora(a.horaSlot) - minutosDoDiaPorHora(b.horaSlot)
  );
  const totalHoje = vendasOrdenadas.length > 0
    ? (vendasOrdenadas[vendasOrdenadas.length - 1].valor || 0)
    : 0;
  const now = new Date();
  const agoraMin = now.getHours() * 60 + now.getMinutes();

  // Acumulador Ponderado Esperado até Agora
  let esperadoAteAgora = 0;
  checkpoints.forEach(slotMin => {
    const metaSlot = calcularMetaProporcionalSlot(slotMin, metaDiaria, checkpoints, diaSemanaHoje);
    if (agoraMin >= slotMin) {
      esperadoAteAgora += metaSlot;
    } else if (agoraMin > slotMin - 60) {
      const pctHora = (agoraMin - (slotMin - 60)) / 60;
      esperadoAteAgora += metaSlot * pctHora;
    }
  });

  // Meta acumulada até cada checkpoint (para comparar com o valor acumulado
  // que o(a) colaborador(a) digita em cada intervalo).
  const metaAcumuladaPorSlot = {};
  let acumuladoMeta = 0;
  checkpoints.forEach(slotMin => {
    acumuladoMeta += calcularMetaProporcionalSlot(slotMin, metaDiaria, checkpoints, diaSemanaHoje);
    metaAcumuladaPorSlot[slotMin] = acumuladoMeta;
  });

  // Tela "Hoje" (mobile, operador): mesma leitura dos números acima, sem
  // fetch próprio — ver o comentário no topo de atualizarPainelHoje.
  atualizarPainelHoje({
    loja: metaOperacaoAtiva, metaDiaria, totalHoje, esperadoAteAgora,
    checkpoints, agoraMin, vendasPorSlot, metaAcumuladaPorSlot
  });

  // Progresso do dia — anel (mesmo raio/circunferência do anel "Hoje" em
  // atualizarPainelHoje: CIRC = 2·π·84 ≈ 527.8). A cor do arco segue o
  // ritmo — verde quando bate/supera o esperado até agora, laranja quando
  // está atrás — mesma regra que antes decidia a cor da barra linear.
  const pct = metaDiaria > 0 ? Math.min(100, (totalHoje / metaDiaria) * 100) : 0;
  const CIRC_META = 527.8;
  const ring = document.getElementById("meta-progresso-ring");
  if (ring) {
    ring.style.strokeDashoffset = String(CIRC_META * (1 - pct / 100));
    ring.style.stroke = totalHoje >= esperadoAteAgora
      ? "var(--tone-success-line)"
      : "var(--tone-warning-line)";
  }
  const ringPct = document.getElementById("meta-progresso-ring-pct");
  if (ringPct) ringPct.textContent = `${Math.round(pct)}%`;
  const label = document.getElementById("meta-progresso-label");
  if (label) label.textContent = `${formatBRL(totalHoje)} / ${formatBRL(metaDiaria)}`;

  // Mensagem motivacional
  const msgEl = document.getElementById("meta-mensagem-motivacional");
  if (msgEl) {
    if (totalHoje >= metaDiaria && metaDiaria > 0) {
      msgEl.textContent = "🎉 Meta do dia batida! Você é incrível!";
      msgEl.style.color = "#10b981";
    } else if (totalHoje >= esperadoAteAgora) {
      msgEl.textContent = "💪 No ritmo certo! Continue assim!";
      msgEl.style.color = "#f59e0b";
    } else {
      msgEl.textContent = "⏰ Um pouco atrás do esperado — vamos acelerar!";
      msgEl.style.color = "#f87171";
    }
  }

  // Streak: intervalos consecutivos que bateram a meta
  const streakEl = document.getElementById("meta-streak-label");
  if (streakEl) {
    const encerrados = checkpoints.filter(slot => agoraMin >= slot);
    let streak = 0;
    for (let i = encerrados.length - 1; i >= 0; i--) {
      const slotMin = encerrados[i];
      const slotStr = horaStrPorMinutos(slotMin);
      const venda = vendasPorSlot[slotStr];
      if (venda && venda.valor >= metaAcumuladaPorSlot[slotMin]) streak++;
      else break;
    }
    if (streak >= 2) {
      streakEl.textContent = `🔥 ${streak} intervalos seguidos batendo a meta hoje!`;
      streakEl.classList.remove("hidden");
    } else {
      streakEl.classList.add("hidden");
    }
  }

  // Venda é ACUMULADA: um intervalo não pode ficar menor que um anterior já
  // confirmado nem maior que um posterior já confirmado (normalmente sinal
  // de erro de digitação). Usado tanto para dar a dica no input quanto para
  // validar antes de enviar ao servidor (que também valida, por segurança).
  const limitesParaSlot = slotMin => {
    let minPermitido = 0;
    let maxPermitido = Infinity;
    vendasOrdenadas.forEach(v => {
      const vMin = minutosDoDiaPorHora(v.horaSlot);
      if (vMin < slotMin && v.valor > minPermitido) minPermitido = v.valor;
      if (vMin > slotMin && v.valor < maxPermitido) maxPermitido = v.valor;
    });
    return { minPermitido, maxPermitido };
  };

  // Grade hora a hora: check-in por intervalo, com trava de 30min
  const tbody = document.getElementById("meta-hora-a-hora-tbody");
  if (tbody) {
    tbody.innerHTML = "";
    checkpoints.forEach(slotMin => {
      const slotStr = horaStrPorMinutos(slotMin);
      const inicioIntervalo = horaStrPorMinutos(slotMin - 60);
      const venda = vendasPorSlot[slotStr];

      let statusHtml, acaoHtml;
      if (venda) {
        statusHtml = `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-success-soft text-success border border-success">✅ Total do dia: ${formatBRL(venda.valor)}</span>`;
        acaoHtml = "—";
      } else {
        const dentroDaJanela = agoraMin >= slotMin - META_JANELA_ABERTURA_ANTES_MIN
          && agoraMin <= slotMin + META_JANELA_FECHAMENTO_DEPOIS_MIN;

        if (agoraMin < slotMin - META_JANELA_ABERTURA_ANTES_MIN) {
          statusHtml = `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-surface-1 text-ink-muted border border-subtle">🔒 Aguardando o horário</span>`;
        } else if (dentroDaJanela) {
          statusHtml = `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-warning-soft text-warning border border-warning">🟡 Aberto até ${horaStrPorMinutos(slotMin + META_JANELA_FECHAMENTO_DEPOIS_MIN)}</span>`;
        } else {
          statusHtml = `<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-danger-soft text-danger border border-danger">⛔ Intervalo perdido</span>`;
        }

        // Campo sempre visível (passado, presente e futuro) para o operador
        // já poder digitar antes da hora — o botão só fica ativo dentro da
        // janela de confirmação (5min antes a 20min depois), que o servidor
        // também valida.
        const inputId = `meta-slot-input-${slotMin}`;
        const desabilitado = dentroDaJanela ? "" : "disabled";
        const classeBotao = dentroDaJanela
          ? "px-2 py-1 bg-success-soft hover:bg-success-hover text-ink font-bold text-xs rounded-lg transition"
          : "px-2 py-1 bg-success-soft text-success font-bold text-xs rounded-lg cursor-not-allowed opacity-60";
        const tituloBotao = dentroDaJanela
          ? "Confirmar o total acumulado deste intervalo"
          : `Só é possível confirmar de ${META_JANELA_ABERTURA_ANTES_MIN}min antes a ${META_JANELA_FECHAMENTO_DEPOIS_MIN}min depois do horário`;
        const { minPermitido } = limitesParaSlot(slotMin);
        const tituloInput = minPermitido > 0
          ? `Venda acumulada do dia até agora, não o valor desta hora. Não pode ser menor que ${formatBRL(minPermitido)}, já confirmado em um intervalo anterior.`
          : "Venda acumulada do dia até agora, não o valor desta hora";
        acaoHtml = `
          <div class="flex items-center justify-end gap-1.5">
            <input type="number" id="${inputId}" step="0.01" min="0" placeholder="Total do dia" title="Venda acumulada do dia até agora, não o valor desta hora" class="w-24 bg-surface-1 border border-subtle text-ink rounded-lg px-2 py-1 text-xs">
            <button type="button" ${desabilitado} title="${tituloBotao}" class="${classeBotao}" data-confirmar-slot="${slotStr}">Confirmar</button>
          </div>
        `;
      }

      // Meta ACUMULADA até este intervalo — é isso que se compara com o
      // valor acumulado que o(a) colaborador(a) digita, não a meta da hora isolada.
      const metaSlot = metaAcumuladaPorSlot[slotMin];
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td class="py-2 px-4 font-mono font-bold">${inicioIntervalo}–${slotStr}</td>
        <td class="py-2 px-4 text-right font-mono">${formatBRL(metaSlot)}</td>
        <td class="py-2 px-4 text-center">${statusHtml}</td>
        <td class="py-2 px-4 text-right">${acaoHtml}</td>
      `;
      tbody.appendChild(tr);
    });

    tbody.querySelectorAll("[data-confirmar-slot]").forEach(btn => {
      btn.addEventListener("click", () => {
        const slotStr = btn.dataset.confirmarSlot;
        const slotMin = minutosDoDiaPorHora(slotStr);
        const input = document.getElementById(`meta-slot-input-${slotMin}`);
        // Aceita vírgula como separador decimal (formato brasileiro digitado
        // por engano em um campo numérico) para não descartar o valor digitado.
        const valorDigitado = (input ? input.value : "").replace(",", ".");
        const valor = parseFloat(valorDigitado);
        if (Number.isNaN(valor) || valor < 0) {
          showToast("Informe um valor válido para o intervalo.", "erro");
          return;
        }

        const { minPermitido, maxPermitido } = limitesParaSlot(slotMin);
        if (valor < minPermitido) {
          showToast(`O valor não pode ser menor que ${formatBRL(minPermitido)}, já confirmado em um intervalo anterior, pois a venda é acumulada e só pode aumentar ao longo do dia.`, "erro");
          return;
        }
        if (valor > maxPermitido) {
          showToast(`O valor não pode ser maior que ${formatBRL(maxPermitido)}, já confirmado em um intervalo posterior. Confira se não houve erro de digitação.`, "erro");
          return;
        }

        confirmarIntervaloMeta(slotStr, valor);
      });
    });
  }
}

// ==========================================================================
// TELA "HOJE" (mobile, operador) — resumo do dia de uma loja só
// --------------------------------------------------------------------------
// Sem fetch próprio: carregarMetaHoraHora() já busca meta do dia + vendas
// confirmadas para alimentar a tabela detalhada (Líder/Owner); estas três
// funções só leem os mesmos números pra desenhar o anel, o check-in do
// intervalo aberto e as pendências. Um único carregamento, duas superfícies
// — evita "Hoje" e "Meta Hora a Hora" mostrarem totais diferentes por terem
// buscado em momentos ligeiramente distintos.
// ==========================================================================
function atualizarPainelHoje(ctx) {
  const semMetaEl = document.getElementById("hoje-sem-meta");
  const conteudoEl = document.getElementById("hoje-conteudo");
  // Nenhum dos dois existe fora da aba "Hoje" — não vale gastar o resto da
  // função quando quem chamou foi a tabela de Meta Hora a Hora sozinha.
  if (!semMetaEl && !conteudoEl) return;

  const lojaEl = document.getElementById("hoje-loja-nome");
  if (lojaEl && metaOperacaoAtiva) lojaEl.textContent = metaOperacaoAtiva;

  if (!ctx) {
    if (semMetaEl) semMetaEl.classList.remove("hidden");
    if (conteudoEl) conteudoEl.classList.add("hidden");
    return;
  }
  if (semMetaEl) semMetaEl.classList.add("hidden");
  if (conteudoEl) conteudoEl.classList.remove("hidden");

  const { loja, metaDiaria, totalHoje, esperadoAteAgora, checkpoints, agoraMin, vendasPorSlot, metaAcumuladaPorSlot } = ctx;
  const pctNum = metaDiaria > 0 ? Math.min(100, (totalHoje / metaDiaria) * 100) : 0;

  // Anel: SVG de raio 84 (mesmo do design mobile publicado) — circunferência
  // 2·π·84 ≈ 527.8. offset 0 = anel cheio, offset = circunferência = vazio.
  const CIRC = 527.8;
  const ring = document.getElementById("hoje-ring-fill");
  if (ring) ring.style.strokeDashoffset = String(CIRC * (1 - pctNum / 100));

  const pctEl = document.getElementById("hoje-ring-pct");
  if (pctEl) pctEl.textContent = `${Math.round(pctNum)}%`;
  const vendidoEl = document.getElementById("hoje-vendido");
  if (vendidoEl) vendidoEl.textContent = formatBRL(totalHoje);
  const metaEl = document.getElementById("hoje-meta");
  if (metaEl) metaEl.textContent = `de ${formatBRL(metaDiaria)}`;

  const ritmoEl = document.getElementById("hoje-ritmo");
  if (ritmoEl) {
    const noRitmo = totalHoje >= esperadoAteAgora;
    ritmoEl.textContent = pctNum >= 100 ? "Meta batida" : noRitmo ? "No ritmo" : "Abaixo do ritmo";
  }

  atualizarCheckinHoje({ checkpoints, agoraMin, vendasPorSlot, metaAcumuladaPorSlot });
  atualizarPendenciasHoje(loja);
}

// Card de check-in: acha o intervalo mais relevante pro momento (o que está
// com a janela aberta agora; senão, o próximo a abrir; senão, o último do
// dia, já fechado) e desenha um dos três estados — confirmado, aguardando
// horário, ou aberto para digitar.
function atualizarCheckinHoje(ctx) {
  const card = document.getElementById("hoje-checkin-card");
  if (!card) return;

  const { checkpoints, agoraMin, vendasPorSlot, metaAcumuladaPorSlot } = ctx;
  if (!checkpoints || checkpoints.length === 0) { card.innerHTML = ""; return; }

  let alvo = checkpoints.find(slotMin =>
    agoraMin >= slotMin - META_JANELA_ABERTURA_ANTES_MIN && agoraMin <= slotMin + META_JANELA_FECHAMENTO_DEPOIS_MIN
  );
  if (!alvo) alvo = checkpoints.find(slotMin => agoraMin < slotMin - META_JANELA_ABERTURA_ANTES_MIN);
  if (!alvo) alvo = checkpoints[checkpoints.length - 1];

  const slotStr = horaStrPorMinutos(alvo);
  const inicioStr = horaStrPorMinutos(alvo - 60);
  const venda = vendasPorSlot[slotStr];
  const dentroDaJanela = agoraMin >= alvo - META_JANELA_ABERTURA_ANTES_MIN && agoraMin <= alvo + META_JANELA_FECHAMENTO_DEPOIS_MIN;

  if (venda) {
    card.innerHTML = `
      <div class="glass-card rounded-2xl border border-success bg-success-soft p-4 flex items-center gap-3">
        <svg class="ico-svg text-success text-xl" aria-hidden="true"><use href="#ico-circle-check"></use></svg>
        <div class="flex flex-col gap-1">
          <span class="font-bold text-sm text-ink-strong">Check-in das ${slotStr} registrado</span>
          <span class="text-xs text-ink-muted">Total do dia: ${formatBRL(venda.valor)}</span>
        </div>
      </div>`;
    return;
  }

  if (!dentroDaJanela) {
    const perdido = agoraMin > alvo + META_JANELA_FECHAMENTO_DEPOIS_MIN;
    card.innerHTML = `
      <div class="glass-card rounded-2xl border border-subtle p-4 flex items-center gap-3">
        <svg class="ico-svg text-ink-muted text-xl" aria-hidden="true"><use href="#ico-clock"></use></svg>
        <div class="flex flex-col gap-1">
          <span class="font-bold text-sm text-ink">${perdido ? "Intervalo das " + slotStr + " perdido" : "Próximo check-in às " + slotStr}</span>
          <span class="text-xs text-ink-muted">${perdido ? "A janela de confirmação já fechou" : `Janela abre ${META_JANELA_ABERTURA_ANTES_MIN}min antes`}</span>
        </div>
      </div>`;
    return;
  }

  const meta = metaAcumuladaPorSlot ? metaAcumuladaPorSlot[alvo] : 0;
  card.innerHTML = `
    <div class="glass-card rounded-2xl p-4 flex flex-col gap-3" style="border: 1.5px solid var(--edge-accent);">
      <div class="flex items-center justify-between gap-2">
        <div class="flex flex-col gap-1">
          <span class="font-display" style="font-size: 18px;">Check-in das ${slotStr}</span>
          <span class="text-xs text-ink-muted">Intervalo ${inicioStr}–${slotStr} · meta acumulada ${formatBRL(meta || 0)}</span>
        </div>
        <span class="px-2.5 py-1 rounded-full text-xs font-extrabold bg-accent-soft border border-accent text-accent ">Aberto</span>
      </div>
      <div class="flex items-center gap-2">
        <span class="text-xs text-ink-muted" style="flex: none;">Vendi</span>
        <input type="number" id="hoje-checkin-valor" step="0.01" min="0" placeholder="Total acumulado do dia" title="Venda acumulada do dia até agora, não o valor desta hora" class="bg-surface-2 border border-subtle text-ink rounded-xl px-3 py-2.5 text-base font-bold flex-1 focus:outline-none focus:border-accent">
      </div>
      <button type="button" id="hoje-checkin-confirmar" class="btn-primary" style="min-height: 48px; font-weight: 700;">Confirmar venda da hora</button>
    </div>`;

  const btn = document.getElementById("hoje-checkin-confirmar");
  if (btn) {
    btn.onclick = () => {
      const input = document.getElementById("hoje-checkin-valor");
      const valorDigitado = (input && input.value ? input.value : "").replace(",", ".");
      const valor = parseFloat(valorDigitado);
      if (Number.isNaN(valor) || valor < 0) {
        showToast("Informe um valor válido para o intervalo.", "erro");
        return;
      }
      confirmarIntervaloMeta(slotStr, valor);
    };
  }
}

// Pendências do dia: navegação real para as três telas que mais geram
// atraso operacional se esquecidas, sem inventar contadores que a tela
// ainda não tem como calcular com segurança (NF-e e Inventário mostram
// texto fixo; só o Fechamento de caixa é checado de verdade, porque
// `registros` já está carregado no cliente e dá pra saber com certeza se
// hoje foi enviado ou não).
function atualizarPendenciasHoje(loja) {
  const box = document.getElementById("hoje-pendencias");
  if (!box) return;

  const hojeIso = new Date().toISOString();
  const fechamentoFeito = (registros || []).some(r =>
    r.loja === loja && r.tipoOperacao === "Fechamento" && mesmoDia(r.dataOperacao, hojeIso)
  );

  const itens = [
    fechamentoFeito ? null : {
      tab: "registro", icon: "fa-box-open", bg: "var(--tone-warning-soft)", fg: "var(--tone-warning-ink)",
      titulo: "Fechamento de caixa não enviado", sub: `Registre o fechamento de hoje em ${loja}`
    },
    { tab: "conferencia-nfe", icon: "fa-file-lines", bg: "var(--tone-info-soft)", fg: "var(--tone-info-ink)",
      titulo: "Conferência de NF-e", sub: "Confira os produtos recebidos contra a nota" },
    { tab: "inventario-estoque", icon: "fa-barcode", bg: "var(--tone-success-soft)", fg: "var(--tone-success-ink)",
      titulo: "Inventário", sub: "Contagem de estoque desta operação" }
  ].filter(Boolean);

  box.innerHTML = itens.map(item => `
    <button type="button" data-hoje-ir="${item.tab}" class="glass-card rounded-2xl border border-subtle p-4 flex items-center gap-3 text-left" style="cursor: pointer;">
      <span style="width: 40px; height: 40px; border-radius: 999px; background: ${item.bg}; display: flex; align-items: center; justify-content: center; flex: none;">
        ${svgIcon(item.icon, "", `color: ${item.fg}; font-size: 15px;`)}
      </span>
      <span class="flex flex-col gap-1" style="min-width: 0;">
        <span class="font-bold text-sm text-ink-strong">${item.titulo}</span>
        <span class="text-xs text-ink-muted">${item.sub}</span>
      </span>
      <svg class="ico-svg" style="color: var(--ink-faint); font-size: 12px; margin-left: auto; flex: none;" aria-hidden="true"><use href="#ico-chevron-right"></use></svg>
    </button>
  `).join("");

  box.querySelectorAll("[data-hoje-ir]").forEach(btn => {
    btn.addEventListener("click", () => ativarTab(btn.dataset.hojeIr));
  });
}

// ==========================================================================
// TELA "AVISOS" — central de pendências, uma página por perfil
// --------------------------------------------------------------------------
// Substitui o antigo dropdown do sino (que só existia para o Owner e só
// mostrava envelopes) por uma aba cheia, alcançável por todos os perfis:
//   · Owner/Líder de Operações veem envelopes aguardando retirada de TODAS
//     as unidades — o mesmo público que já recebia e-mail/push desse aviso
//     (ver getDestinatariosNotificacao, que agrupa os dois papéis).
//   · Operador (consultora) vê só os envelopes da própria
//     loja — o recorte que interessa a quem opera uma unidade só.
// O estado de "lido" continua em localStorage (notificacoes_lidas), como
// antes: é por dispositivo, não por conta, mas é o que já existia e migrar
// pra um estado no servidor é fora do escopo desta tela.
// ==========================================================================
// --- Validade do inventário ---
// Dias inteiros até a validade (0 = vence hoje, negativo = vencido); null sem data.
function diasParaVencer(validade) {
  if (!validade) return null;
  const v = new Date(validade);
  if (isNaN(v.getTime())) return null;
  const hoje = new Date();
  return Math.round((new Date(v.getFullYear(), v.getMonth(), v.getDate()) - new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate())) / 86400000);
}

function isVencido(p) {
  const dias = diasParaVencer(p && p.validade);
  return dias !== null && dias < 0;
}

// Sem estoque (0 ou sem contagem) sai da tela; o item continua guardado e vai na planilha.
// Exceção: produto recém-adicionado por bipe, que ainda vai receber a quantidade.
const invAguardandoContagem = new Set();

function isZerado(p) {
  const q = p && p.countedQty;
  if (q === "" || q === null || q === undefined) return !invAguardandoContagem.has(p && p.code);
  return Number(q) === 0;
}

// Só ao terminar de digitar, para "05" não perder o campo; devolve o foco ao campo seguinte.
function ocultarSeZerado(p) {
  if (!isZerado(p)) return;
  setTimeout(() => {
    const code = document.activeElement?.classList.contains("qty-input") ? document.activeElement.dataset.code : null;
    renderTable();
    if (code) [...document.querySelectorAll(".qty-input")].find(i => i.dataset.code === code && i.offsetParent)?.focus();
    showToast("Produto sem estoque saiu da lista.", "info");
  }, 0);
}

const DIAS_AVISO_VALIDADE = 40;

function lojaDoOperador() {
  const unidade = String((currentUser && currentUser.unidade) || "");
  return /^\d+$/.test(unidade) ? unidade : currentStore;
}

// Só o operador (consultora) recebe o aviso, com os produtos da própria loja.
function obterProdutosAVencer() {
  if (!currentUser || currentUser.role !== "consultora") return [];
  return dbBridge.getInventarioLoja(lojaDoOperador())
    .map(i => ({ ...i, dias: diasParaVencer(i.validade) }))
    .filter(i => i.dias !== null && i.dias >= 0 && i.dias <= DIAS_AVISO_VALIDADE && String(i.countedQty) !== "0")
    .sort((a, b) => a.dias - b.dias);
}

// Sino, itens "Avisos" dos menus e faixa do topo.
function destacarProdutosAVencer(lista) {
  const n = lista.length;
  document.querySelectorAll('#btn-notificacoes, .bottom-nav-btn[data-tab="avisos"]').forEach(el => {
    el.classList.toggle("alerta-vencimento", n > 0);
    el.dataset.vencendo = n;
  });
  const faixa = document.getElementById("faixa-vencimento");
  if (!faixa) return;
  faixa.classList.toggle("hidden", !(n > 0 && ["hoje", "registro"].includes(currentActiveTab)));
  if (n > 0) {
    const d = lista[0].dias;
    const quando = d === 0 ? "vence hoje" : `vence em ${d} dia${d === 1 ? "" : "s"}`;
    document.getElementById("faixa-vencimento-texto").textContent =
      n === 1 ? `1 produto a vencer · ${quando}` : `${n} produtos a vencer · o primeiro ${quando}`;
  }
}

// O inventário muda em rajadas (carga da loja inteira): junta tudo numa atualização só.
let _avisosVencimentoTimer = null;
function agendarAtualizacaoAvisos() {
  clearTimeout(_avisosVencimentoTimer);
  _avisosVencimentoTimer = setTimeout(() => {
    if (!currentUser) return;
    if (currentActiveTab === "avisos") renderAvisos(); else atualizarNotificacoes();
  }, 200);
}

function abrirInventarioDoOperador() {
  const loja = lojaDoOperador();
  const seletor = document.querySelector(".store-selector, #store-selector");
  if (seletor && currentStore !== loja) {
    seletor.value = loja;
    seletor.dispatchEvent(new Event("change"));
  }
  ativarTab("inventario-estoque");
}

function obterAvisosPendentes() {
  if (!currentUser) return [];

  const todos = (registros || [])
    .filter(r => r.status === "aguardando_retirada" && (Number(r.valorEnvelope) || 0) > 0)
    .map(r => ({ id: r.id, loja: r.loja, valor: Number(r.valorEnvelope) || 0, data: r.dataOperacao, consultor: r.consultor, origem: "Cacau Show" }));

  const vePerfilCompleto = currentUser.role === "owner" || currentUser.role === "consultora_dashboard";
  const filtrados = vePerfilCompleto
    ? todos
    // Operador: só a própria loja — currentUser.unidade é o código (ex.
    // "9175"), r.loja é o nome ("Marambaia"); getLojaNomePorCodigo converte.
    : todos.filter(p => p.loja === getLojaNomePorCodigo(currentUser.unidade) || p.consultor === currentUser.nome);

  return filtrados.sort((a, b) => new Date(b.data) - new Date(a.data));
}

function renderAvisos() {
  const lista = document.getElementById("avisos-lista");
  if (!lista) return;

  atualizarNotificacoes(); // sincroniza o badge do sino com o que a página mostra
  const pendentes = obterAvisosPendentes();
  let lidas = [];
  try { lidas = JSON.parse(localStorage.getItem("notificacoes_lidas")) || []; } catch (e) { lidas = []; }

  const aVencer = obterProdutosAVencer();
  if (pendentes.length === 0 && aVencer.length === 0) {
    lista.innerHTML = `
      <div class="glass-card rounded-2xl border border-subtle p-8 flex flex-col items-center gap-2 text-center">
        <svg class="ico-svg text-ink-faint text-2xl" aria-hidden="true"><use href="#ico-bell-slash"></use></svg>
        <span class="text-sm font-bold text-ink">Nenhuma pendência agora</span>
        <span class="text-xs text-ink-muted">Avisos de envelopes aguardando retirada aparecem aqui.</span>
      </div>`;
    return;
  }

  // Monta com createElement + closures, não innerHTML+dataset: o id do
  // registro é numérico, e ida-e-volta por atributo HTML (dataset) o
  // transformaria em string — `lidas.includes(id)` pararia de bater e um
  // aviso marcado como lido voltaria a aparecer como novo a cada render.
  lista.innerHTML = "";
  if (aVencer.length) {
    const titulo = document.createElement("h3");
    titulo.className = "font-bold text-sm text-ink-strong";
    titulo.textContent = `Produtos a vencer (${aVencer.length})`;
    lista.appendChild(titulo);
  }
  aVencer.forEach(i => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = `aviso-validade ${i.dias <= 20 ? "inv-critico" : "inv-alerta"}`;
    const nome = document.createElement("span");
    nome.className = "font-bold text-sm";
    nome.textContent = i.description || i.code;
    const detalhe = document.createElement("span");
    detalhe.className = "text-xs";
    const qtd = i.countedQty === "" || i.countedQty === undefined ? "não contada" : i.countedQty;
    detalhe.textContent = `Validade ${new Date(i.validade).toLocaleDateString("pt-BR")} · ${i.dias === 0 ? "vence hoje" : `${i.dias} dia${i.dias === 1 ? "" : "s"}`} · Quantidade: ${qtd}`;
    item.append(nome, detalhe);
    item.addEventListener("click", abrirInventarioDoOperador);
    lista.appendChild(item);
  });
  pendentes.forEach(p => {
    const naoLida = !lidas.includes(p.id);
    let dataFormatada = p.data;
    try { dataFormatada = new Date(p.data).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" }); } catch (e) {}
    const origemFg = p.origem === "Cacau Show" ? "var(--tone-accent-ink)" : "#c0396b";
    const origemBg = p.origem === "Cacau Show" ? "var(--tone-accent-soft)" : "#ffe3ee";

    const item = document.createElement("button");
    item.type = "button";
    item.className = "glass-card rounded-2xl p-4 flex items-start gap-3 text-left";
    item.style.cursor = "pointer";
    item.style.border = `1.5px solid ${naoLida ? "var(--edge-accent)" : "var(--edge-subtle)"}`;
    item.style.background = naoLida ? "var(--surface-1)" : "var(--surface-2)";
    item.innerHTML = `
      <span style="width: 38px; height: 38px; border-radius: 999px; background: var(--tone-warning-soft); display: flex; align-items: center; justify-content: center; flex: none;">
        <svg class="ico-svg" style="color: var(--tone-warning-ink); font-size: 15px;" aria-hidden="true"><use href="#ico-box-open"></use></svg>
      </span>
      <span class="flex flex-col gap-1" style="min-width: 0; flex: 1;">
        <span class="flex items-center gap-2">
          <span class="px-2 py-0.5 rounded-full text-xs font-extrabold " style="background: ${origemBg}; color: ${origemFg};">${p.origem}</span>
          <span class="text-xs text-ink-faint">${dataFormatada}</span>
        </span>
        <span class="font-bold text-sm text-ink-strong">${p.loja}</span>
        <span class="text-xs text-ink-muted">${formatBRL(p.valor)} · registrado por ${p.consultor}</span>
      </span>`;
    item.addEventListener("click", () => {
      if (naoLida) marcarComoLida(p.id);
      renderAvisos();
    });
    lista.appendChild(item);
  });
}


// Relatório de Ponto por Operação (Líder de Operações/Owner): agrega os
// registros de todas as colaboradoras, agrupados por colaboradora + dia.
async function carregarRelatorioPontoOperacao(operacao) {
  const tbody = document.getElementById("ponto-relatorio-tbody");
  if (!tbody) return;

  tbody.innerHTML = `<tr class="text-ink-muted text-center"><td colspan="7" class="py-8">Carregando...</td></tr>`;

  try {
    const res = await fetch(`${API_BASE}/ponto/relatorio?operacao=${encodeURIComponent(operacao)}`);
    const data = await res.json();
    const registros = (data && data.registros) || [];

    if (registros.length === 0) {
      tbody.innerHTML = `<tr class="text-ink-muted text-center"><td colspan="7" class="py-8">Nenhum registro encontrado para esta operação.</td></tr>`;
      return;
    }

    // Agrupar por colaboradora + dia (YYYY-MM-DD)
    const grouped = {};
    registros.forEach(r => {
      const dStr = pontoDataLocal(r.timestamp);
      const key = `${r.usuario}_${dStr}`;
      if (!grouped[key]) grouped[key] = { usuario: r.usuario, operacao: r.operacao, data: dStr };
      grouped[key][r.tipo] = r.timestamp;
    });

    const linhas = Object.values(grouped).sort((a, b) => b.data.localeCompare(a.data) || a.usuario.localeCompare(b.usuario));

    tbody.innerHTML = "";
    linhas.forEach(linha => {
      const ent = linha["ENTRADA"] ? new Date(linha["ENTRADA"]) : null;
      const sInt = linha["SAIDA_INTERVALO"] ? new Date(linha["SAIDA_INTERVALO"]) : null;
      const rInt = linha["RETORNO_INTERVALO"] ? new Date(linha["RETORNO_INTERVALO"]) : null;
      const sai = linha["SAIDA"] ? new Date(linha["SAIDA"]) : null;

      const tr = document.createElement("tr");
      tr.className = "hover:bg-surface-hover transition-all border-b border-subtle";
      tr.innerHTML = `
        <td class="py-3 px-4 font-bold">${linha.usuario}</td>
        <td class="py-3 px-4">${linha.operacao || "—"}</td>
        <td class="py-3 px-4 font-mono">${formatDate(new Date(linha.data + "T12:00:00"))}</td>
        <td class="py-3 px-4 text-center">${ent ? formatTime(ent) : "-"}</td>
        <td class="py-3 px-4 text-center text-ink-muted">${sInt ? formatTime(sInt) : "-"}</td>
        <td class="py-3 px-4 text-center text-ink-muted">${rInt ? formatTime(rInt) : "-"}</td>
        <td class="py-3 px-4 text-center">${sai ? formatTime(sai) : "-"}</td>
      `;
      tbody.appendChild(tr);
    });
  } catch (err) {
    console.error("Erro ao carregar relatório de ponto por operação:", err);
    tbody.innerHTML = `<tr class="text-danger text-center"><td colspan="7" class="py-8">Erro ao carregar o relatório.</td></tr>`;
  }
}

// Mesmos códigos do cadastro de Colaboradores (ver renderizarColaboradores),
// sem emoji: fonte Helvetica do jsPDF não renderiza esses glifos no PDF.
// Só lojas Cacau Show: o Espelho de Ponto é exclusivo desse módulo.
const UNIDADE_LABEL_TEXTO = {
  "9175": "9175 - Marambaia",
  "4304": "4304 - Icoaraci",
  "all": "Todas as Operações"
};

// Monta o PDF do Espelho de Ponto e devolve o `doc` do jsPDF (sem salvar) —
// reaproveitado tanto pelo download direto quanto pelo envio por e-mail ao
// contador, pra não duplicar o layout em dois lugares.
async function gerarDocEspelhoPontoPDF() {
  const { jsPDF } = window.jspdf;

  inicializarPontoDb();
  const records = await pontoDb.time_records.where("usuario").equals(currentUser.nome).toArray();

  const doc = new jsPDF();

  // Colors & Styles
  doc.setFillColor(74, 18, 26); // Burgundy primary color
  doc.rect(0, 0, 210, 40, "F");

  doc.setTextColor(255, 255, 255);
  doc.setFont("Helvetica", "bold");
  doc.setFontSize(22);
  doc.text("ESPELHO DE PONTO ELETRÔNICO", 15, 18);

  doc.setFontSize(10);
  doc.setFont("Helvetica", "normal");
  doc.text(`Portaria 671/2021 MTP - Identificação e Controle de Jornada`, 15, 28);
  doc.text(`Emissão: ${new Date().toLocaleDateString("pt-BR")} ${new Date().toLocaleTimeString("pt-BR")}`, 150, 28);

  // Colaborador Info — a Unidade/Loja aqui é a do CADASTRO (a quem o
  // trabalhador pertence), não a operação de cada batida individual.
  doc.setTextColor(51, 51, 51);
  doc.setFont("Helvetica", "bold");
  doc.setFontSize(12);
  doc.text("DADOS DO TRABALHADOR", 15, 52);

  doc.setFont("Helvetica", "normal");
  doc.setFontSize(10);
  doc.text(`Nome do Colaborador: ${currentUser.nome}`, 15, 60);
  doc.text(`Unidade/Loja: ${UNIDADE_LABEL_TEXTO[currentUser.unidade] || "Não informado"}`, 110, 60);
  doc.text(`Cargo / Função: ${currentUser.role.toUpperCase()}`, 15, 66);
  doc.text(`CPF: ${currentUser.cpf || "Não informado"}`, 15, 72);
  if (currentUser.dataAdmissao) {
    doc.text(`Data de Admissão: ${formatDate(new Date(currentUser.dataAdmissao + "T12:00:00"))}`, 110, 72);
  }

  // Table header
  doc.setFillColor(240, 240, 240);
  doc.rect(15, 82, 180, 8, "F");
  doc.setFont("Helvetica", "bold");
  doc.text("Data", 17, 87);
  doc.text("Entrada", 52, 87);
  doc.text("Almoço", 82, 87);
  doc.text("Retorno", 112, 87);
  doc.text("Saída", 142, 87);
  doc.text("Saldo", 172, 87);

  // Group records by date
  const grouped = {};
  records.forEach(r => {
    const dStr = pontoDataLocal(r.timestamp);
    if (!grouped[dStr]) grouped[dStr] = {};
    grouped[dStr][r.tipo] = r.timestamp;
  });

  const dates = Object.keys(grouped).sort((a, b) => a.localeCompare(b));
  
  doc.setFont("Helvetica", "normal");
  let y = 96;
  
  dates.forEach(d => {
    if (y > 270) {
      doc.addPage();
      y = 20;
    }
    const day = grouped[d];
    const ent = day["ENTRADA"] ? new Date(day["ENTRADA"]) : null;
    const sInt = day["SAIDA_INTERVALO"] ? new Date(day["SAIDA_INTERVALO"]) : null;
    const rInt = day["RETORNO_INTERVALO"] ? new Date(day["RETORNO_INTERVALO"]) : null;
    const sai = day["SAIDA"] ? new Date(day["SAIDA"]) : null;

    let workedMs = 0;
    if (ent && sInt) workedMs += (sInt - ent);
    if (rInt && sai) workedMs += (sai - rInt);

    const tHours = Math.floor(workedMs / 3600000);
    const tMins = Math.floor((workedMs % 3600000) / 60000);
    const saldoText = `${tHours.toString().padStart(2, '0')}:${tMins.toString().padStart(2, '0')}`;

    doc.text(formatDate(new Date(d + "T12:00:00")), 17, y);
    doc.text(ent ? formatTime(ent) : "-", 52, y);
    doc.text(sInt ? formatTime(sInt) : "-", 82, y);
    doc.text(rInt ? formatTime(rInt) : "-", 112, y);
    doc.text(sai ? formatTime(sai) : "-", 142, y);
    doc.text(saldoText, 172, y);

    // separator line
    doc.setDrawColor(230, 230, 230);
    doc.line(15, y+2, 195, y+2);
    y += 8;
  });

  // Footer & Signature conformidade Portaria 671
  if (y > 240) {
    doc.addPage();
    y = 30;
  }

  y += 10;
  doc.setFont("Helvetica", "bold");
  doc.text("ASSINATURA DO COLABORADOR E CERTIFICAÇÃO DIGITAL", 15, y);
  
  y += 8;
  doc.setFont("Helvetica", "normal");
  doc.setFontSize(8);
  const cryptoHash = await calcularHashSha256(records.map(r => r.hash).join(""));
  doc.text(`Hash de Integridade (Portaria 671): ${cryptoHash}`, 15, y);
  
  y += 20;
  doc.line(15, y, 100, y);
  doc.line(110, y, 195, y);
  y += 4;
  doc.text("Assinatura do Colaborador(a)", 40, y);
  doc.text("Assinatura Cacau Show / Gestor", 135, y);

  const nomeArquivo = `Espelho_Ponto_${currentUser.nome}_${new Date().getMonth() + 1}.pdf`;
  return { doc, nomeArquivo };
}

async function exportarEspelhoPontoPDF() {
  if (!currentUser) return;
  const { doc, nomeArquivo } = await gerarDocEspelhoPontoPDF();
  doc.save(nomeArquivo);
}

// Gera a mesma Folha de Ponto e manda por e-mail pro contador cadastrado em
// Configurações — clique manual, sem agendamento automático no servidor.
async function enviarFolhaPontoPorEmailContador() {
  if (!currentUser) return;

  const emailContador = (config && config.contadorEmail) || "";
  if (!emailContador) {
    showModal("Nenhum e-mail de contador cadastrado ainda. Configure em Configurações → Dados do Contador antes de enviar.", { icon: "⚠️", title: "Contador não configurado" });
    return;
  }

  const btn = document.getElementById("btn-ponto-email-contador");
  const textoOriginal = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="ico-svg ico-spin" aria-hidden="true"><use href="#ico-spinner"></use></svg> Enviando...`;
  }

  try {
    const { doc, nomeArquivo } = await gerarDocEspelhoPontoPDF();
    const pdfBase64 = doc.output("datauristring");
    const mesReferencia = new Date().toLocaleDateString("pt-BR", { month: "long", year: "numeric" });

    const res = await fetch(`${API_BASE}/ponto/folha-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: emailContador,
        assunto: `Folha de Ponto — ${currentUser.nome} — ${mesReferencia}`,
        mensagem: `Olá! Segue em anexo a folha de ponto de ${currentUser.nome} referente a ${mesReferencia}.`,
        pdfBase64,
        nomeArquivo,
        remetente: currentUser.nome
      })
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);

    showToast(`Folha de ponto enviada para ${emailContador}!`, "sucesso");
  } catch (err) {
    console.error("Erro ao enviar folha de ponto por e-mail:", err);
    showToast("Não foi possível enviar por e-mail. Verifique o e-mail do contador em Configurações.", "erro");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = textoOriginal;
    }
  }
}


// ==========================================================================
// IMPORTAÇÃO DA META DO ANO
// Estrutura pronta para receber a importação — o modelo de arquivo ainda
// será definido; por ora o painel lista as metas já importadas via API.
// ==========================================================================
async function renderImportarMeta() {
  const lista = document.getElementById("metas-importadas-lista");
  if (!lista) return;
  lista.innerHTML = '<span class="text-muted">Carregando…</span>';
  try {
    const res = await fetch(`${API_BASE}/metas`);
    const metas = await res.json();
    if (!Array.isArray(metas) || metas.length === 0) {
      lista.innerHTML = '<span class="text-muted">Nenhuma meta importada ainda.</span>';
      return;
    }
    lista.innerHTML = metas.map(m => `
      <div class="flex justify-between items-center py-2.5 border-b border-border last:border-0">
        <div>
          <strong class="text-sm text-ink">${m.loja} — ${m.ano}</strong>
          <div class="text-xs text-muted">Meta anual: ${m.metaAnual != null ? formatBRL(m.metaAnual) : "—"} · Importado em ${formatDataHora(m.importadoEm)}</div>
        </div>
        <button type="button" class="btn-mini-outline" onclick="excluirMetaImportada(${m.id})" aria-label="Excluir meta"><svg class="ico-svg" aria-hidden="true"><use href="#ico-trash-can"></use></svg></button>
      </div>
    `).join("");
  } catch (e) {
    lista.innerHTML = '<span class="text-muted">Não foi possível carregar as metas importadas.</span>';
  }
}

async function excluirMetaImportada(id) {
  const ok = await showConfirm("Excluir esta meta importada?", { confirmText: "Excluir", confirmClass: "btn-danger" });
  if (!ok) return;
  try {
    const res = await fetch(`${API_BASE}/metas/${id}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast("Meta removida.", "sucesso");
    renderImportarMeta();
  } catch (e) {
    showToast("Erro ao remover meta.", "erro");
  }
}

/* ==========================================================================
   ATUALIZAÇÃO DOS DADOS (sem tempo real)
   Os dados são relidos ao abrir a tela, ao voltar para o app (no máximo a cada
   5 minutos) e pelo botão "Atualizar".
   ========================================================================== */

const INTERVALO_VOLTA_MS = 5 * 60 * 1000;
const INTERVALO_TELA_MS = 30 * 1000; // evita reler a mesma coisa ao alternar abas
var _lidoEm = {};
var _ultimaAtualizacaoGeral = Date.now();

// Redesenha só quando ninguém estiver digitando numa quantidade ou validade.
const _rendersAguardando = new Set();
function quandoLivre(chave, render) {
  if (_rendersAguardando.has(chave)) return;
  const tentar = () => {
    const ativo = document.activeElement;
    if (ativo && ativo.matches(".qty-input, .validade-input, .validade-cartao, .nf-qty-input")) {
      _rendersAguardando.add(chave);
      setTimeout(tentar, 1500);
      return;
    }
    _rendersAguardando.delete(chave);
    render();
  };
  tentar();
}

async function sincronizarInventarioDaLoja(loja) {
  const alvo = loja || currentStore;
  const itens = await dbBridge.carregarDoServidor(alvo);
  if (!itens) return false;
  if (String(alvo) !== String(currentStore)) return true;

  quandoLivre("inventario", () => {
    loadInventoryForCurrentStore();
    renderTable();
  });
  return true;
}

async function iniciarSincronizacaoDoInventario() {
  await dbBridge.migrarLocalParaServidor();
  await dbBridge.enviarPendentes();
  await sincronizarInventarioDaLoja(currentStore);
}

async function atualizarRegistros() {
  const antes = new Set(registros.map(r => r.id));
  const url = historicoCompleto ? `${API_BASE}/registros` : `${API_BASE}/registros?desde=${desdeJanelaRegistros()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const lista = await res.json();
  if (!Array.isArray(lista)) return;

  const locais = new Map(registros.map(r => [r.id, r]));
  const vindos = new Set(lista.map(r => r.id));
  lista.forEach(r => {
    const local = locais.get(r.id);
    if (local && local.fotoEnvelope && !r.fotoEnvelope) r.fotoEnvelope = local.fotoEnvelope;
  });
  // O que ainda está na fila offline (ou foi criado durante a leitura) continua na tela.
  getSyncQueue().forEach(i => {
    if (i.type === "CREATE" && i.data && !vindos.has(i.data.id)) { lista.unshift(i.data); vindos.add(i.data.id); }
    if (i.type === "UPDATE") Object.assign(lista.find(r => r.id === i.id) || {}, i.data);
  });
  registros.forEach(r => {
    if (!antes.has(r.id) && !vindos.has(r.id)) lista.unshift(r);
  });
  registros = lista;
  salvarCacheLocal(STORAGE_KEY, registros);
}

async function atualizarNfs() {
  if (!(await sincronizarNfsDoServidor())) return;
  quandoLivre("nf", () => {
    // A galeria fecha a área de conferência: com uma nota aberta, só a tabela.
    const area = document.getElementById("nf-work-area");
    if (area && !area.classList.contains("hidden")) {
      updateNfStats();
      renderNfTable();
    } else if (currentActiveTab === "conferencia-nfe") {
      renderNfCardsGallery();
    }
  });
}

async function atualizarInventario() {
  await dbBridge.enviarPendentes();
  await sincronizarInventarioDaLoja(currentStore);
  if (currentUser && currentUser.role === "consultora" && lojaDoOperador() !== currentStore) {
    await dbBridge.carregarDoServidor(lojaDoOperador());
  }
}

async function atualizarRegistrosNaTela() {
  await lerFontes(["registros"], true);
  renderizarRegistrosDaTela(currentActiveTab);
}

// Quem pede a retirada: pedidos ainda sem resposta, para avisar quando sair.
const chaveAcompanhadas = () => `cacaushow_retiradas_aguardando_${currentUser.nome}`;

function acompanharSolicitacao(id) {
  localStorage.setItem(chaveAcompanhadas(), JSON.stringify([...carregarJSON(chaveAcompanhadas(), []), id]));
}

async function acompanharMinhasSolicitacoes() {
  if (!currentUser || !LIDERES_QUE_PRECISAM_AUTORIZACAO.includes(currentUser.nome)) return;
  const res = await fetch(`${API_BASE}/solicitacoes-retirada`);
  if (!res.ok) return;
  const lista = await res.json();
  if (!Array.isArray(lista)) return;

  const aguardando = new Set(carregarJSON(chaveAcompanhadas(), []));
  const avisos = [];
  lista.filter(s => s.solicitadoPor === currentUser.nome).forEach(s => {
    if (s.status === "pendente") { aguardando.add(s.id); return; }
    if (!aguardando.delete(s.id)) return;
    const por = s.autorizadoPor || "o responsável";
    const quanto = `${formatBRL(s.valorTotal || 0)} (Operação ${s.loja || "-"})`;
    avisos.push(s.status === "aprovada"
      ? `Sua retirada de ${quanto} foi autorizada por ${por}.`
      : `Sua retirada de ${quanto} foi recusada por ${por}.${s.motivoRecusa ? " Motivo: " + s.motivoRecusa : ""}`);
  });
  localStorage.setItem(chaveAcompanhadas(), JSON.stringify([...aguardando]));
  if (avisos.length) showModal(avisos.join("\n"), { title: "Resposta da retirada" });
}

// Pedidos de retirada: abre os novos para o owner e fecha os já respondidos.
async function atualizarSolicitacoes() {
  await acompanharMinhasSolicitacoes();
  if (!souOwnerAutorizador()) return;
  const res = await fetch(`${API_BASE}/solicitacoes-retirada?status=pendente`);
  if (!res.ok) return;
  const pendentes = await res.json();
  if (!Array.isArray(pendentes)) return;
  const ids = new Set(pendentes.map(s => s.id));
  filaAutorizacaoRetirada = filaAutorizacaoRetirada.filter(s => ids.has(s.id));
  if (solicitacaoRetiradaAtual && !ids.has(solicitacaoRetiradaAtual.id)) {
    removerSolicitacaoDaFila(solicitacaoRetiradaAtual.id, "Essa solicitação já foi respondida.");
  }
  pendentes.forEach(enfileirarSolicitacaoRetirada);
}

const FONTES_DE_DADOS = {
  registros: atualizarRegistros,
  solicitacoes: atualizarSolicitacoes,
  nfs: atualizarNfs,
  inventario: atualizarInventario,
  colaboradores: () => carregarColaboradores()
};

// Relê as fontes pedidas; sem "forcar", pula o que foi lido há pouco.
async function lerFontes(nomes, forcar) {
  const vencidas = nomes.filter(n => forcar || Date.now() - (_lidoEm[n] || 0) >= INTERVALO_TELA_MS);
  vencidas.forEach(n => { _lidoEm[n] = Date.now(); });
  const resultados = await Promise.allSettled(vencidas.map(n => FONTES_DE_DADOS[n]()));
  resultados.forEach((r, i) => {
    if (r.status === "rejected") {
      delete _lidoEm[vencidas[i]];
      console.error(`Falha ao atualizar ${vencidas[i]}:`, r.reason);
    }
  });
  return { lidas: vencidas, ok: resultados.every(r => r.status === "fulfilled") };
}

function renderizarRegistrosDaTela(tab) {
  if (tab === "dashboard") renderDashboard();
  else if (tab === "historico") renderHistorico();
  else if (tab === "mensal") renderMensal();
  atualizarNotificacoes();
}

const FONTES_POR_TELA = {
  registro: ["registros", "solicitacoes"],
  dashboard: ["registros", "solicitacoes"],
  historico: ["registros", "solicitacoes"],
  mensal: ["registros"],
  "conferencia-nfe": ["nfs"],
  "inventario-estoque": ["inventario"],
  avisos: ["inventario"]
};

// Chamada por ativarTab(): a tela abre com o que há no aparelho e é relida em seguida.
async function atualizarAoAbrir(tab) {
  if (!currentUser) return;
  if (tab === "nfe-owner") carregarNfesOwner();
  if (!API_ONLINE || !FONTES_POR_TELA[tab]) return;
  const { lidas } = await lerFontes(FONTES_POR_TELA[tab], false);
  if (currentActiveTab !== tab) return;
  if (lidas.includes("registros")) renderizarRegistrosDaTela(tab);
  if (tab === "avisos" && lidas.includes("inventario")) renderAvisos();
}

// Botão "Atualizar", volta ao app, reconexão e toque na notificação: relê tudo.
var _atualizando = null;
function atualizarDados(opcoes = {}) {
  if (!_atualizando) _atualizando = relerTudo(opcoes).finally(() => { _atualizando = null; });
  return _atualizando;
}

async function relerTudo({ manual = false }) {
  if (!currentUser || sessaoRecusada) return;
  if (!API_ONLINE) {
    if (manual && !(await checkApiConnection())) showToast("Sem conexão: não foi possível atualizar.", "warning");
    if (!API_ONLINE) return;
  }
  _ultimaAtualizacaoGeral = Date.now();
  await processarFilaSync({ silencioso: true }); // o que está na fila sobe antes da leitura
  const { ok } = await lerFontes(Object.keys(FONTES_DE_DADOS), true);

  const tab = currentActiveTab;
  renderizarRegistrosDaTela(tab);
  if (tab === "avisos") renderAvisos();
  if (tab === "meta-hora-hora" || tab === "hoje") carregarMetaHoraHora();
  if (tab === "importar-meta") renderImportarMeta();
  if (tab === "nfe-owner") carregarNfesOwner();
  if (tab === "auditoria") carregarAuditoria();
  if (tab === "colaboradores") renderizarColaboradores();
  if (tab === "controle-ponto") {
    atualizarHistoricoPonto();
    const abaAtiva = document.querySelector(".ponto-relatorio-tab.bg-accent-soft");
    if (abaAtiva) carregarRelatorioPontoOperacao(abaAtiva.dataset.operacao);
  }
  if (manual) showToast(ok ? "Dados atualizados." : "Parte dos dados não pôde ser atualizada.", ok ? "sucesso" : "warning");
}

// Fim da carga inicial (inicializarDados).
function aposCargaInicial() {
  if (!API_ONLINE) {
    _esteveOffline = true;
    agendarReenvio();
    return;
  }
  ["registros", "nfs", "colaboradores"].forEach(n => { _lidoEm[n] = Date.now(); });
  _ultimaAtualizacaoGeral = Date.now();
  if (getSyncQueue().length > 0) processarFilaSync();
  iniciarSincronizacaoDoInventario();
  // Ponto batido sem sessão fica no aparelho até alguém entrar.
  if (typeof Dexie !== "undefined") processarFilaOfflinePonto().catch(e => console.error("Fila do ponto:", e));
}

document.getElementById("btn-atualizar-dados").addEventListener("click", async () => {
  setLoading("btn-atualizar-dados", true);
  try {
    await atualizarDados({ manual: true });
  } finally {
    setLoading("btn-atualizar-dados", false);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    dbBridge.enviarPendentes({ keepalive: true });
    return;
  }
  if (!API_ONLINE) {
    checkApiConnection();
    return;
  }
  dbBridge.enviarPendentes();
  if (Date.now() - _ultimaAtualizacaoGeral >= INTERVALO_VOLTA_MS) atualizarDados();
});
window.addEventListener("pagehide", () => dbBridge.enviarPendentes({ keepalive: true }));

// Toque numa notificação com o app aberto (ver sw.js): abre a tela e relê na hora.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (!event.data || event.data.type !== "NOTIFICACAO_ABERTA" || !currentUser) return;
    const tab = new URL(event.data.url, location.origin).searchParams.get("tab");
    if (tab && (TABS_POR_ROLE[currentUser.role] || []).includes(tab)) ativarTab(tab);
    atualizarDados();
  });
  navigator.serviceWorker.startMessages();
}


// ==========================================================================
// MÓDULO: CONFERÊNCIA NFE (EXCLUSIVO OWNER)
// ==========================================================================

let nfeLista = [];

function isUsuarioOwner() {
  if (!currentUser) return false;
  const role = (currentUser.role || "").toLowerCase();
  const nome = (currentUser.nome || "").toLowerCase();
  return role === "owner" || nome === "bruno" || nome === "isabella";
}

function inicializarModuloNfeOwner() {
  const btnTab = document.getElementById("tab-btn-nfe-owner");
  if (btnTab) {
    btnTab.classList.toggle("hidden", !isUsuarioOwner());
  }

  const btnNovaNfe = document.getElementById("btn-nova-nfe-modal");
  const modalNfe = document.getElementById("modal-nfe");
  const btnFecharModal = document.getElementById("btn-fechar-modal-nfe");
  const btnCancelar = document.getElementById("btn-cancelar-nfe");
  const formNfe = document.getElementById("form-nfe");
  const btnFiltrar = document.getElementById("nfe-btn-filtrar");

  if (btnNovaNfe) {
    btnNovaNfe.addEventListener("click", () => {
      if (modalNfe) {
        formNfe.reset();
        document.getElementById("nfe-form-data").value = new Date().toISOString().split("T")[0];
        modalNfe.classList.remove("hidden");
        modalNfe.classList.add("flex");
      }
    });
  }

  const fecharModal = () => {
    if (modalNfe) {
      modalNfe.classList.add("hidden");
      modalNfe.classList.remove("flex");
    }
  };

  if (btnFecharModal) btnFecharModal.addEventListener("click", fecharModal);
  if (btnCancelar) btnCancelar.addEventListener("click", fecharModal);

  if (formNfe) {
    formNfe.addEventListener("submit", async (e) => {
      e.preventDefault();
      const loja = document.getElementById("nfe-form-loja").value;
      const numeroNfe = document.getElementById("nfe-form-numero").value;
      const valor = document.getElementById("nfe-form-valor").value;
      const dataEmissao = document.getElementById("nfe-form-data").value;
      const observacoes = document.getElementById("nfe-form-obs").value;

      try {
        const res = await fetch(`${API_BASE}/nfe?usuario=${encodeURIComponent(currentUser ? currentUser.nome : 'Owner')}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ loja, numeroNfe, valor, dataEmissao, observacoes })
        });
        const data = await res.json();
        if (data.success) {
          showToast("NFE registrada com sucesso!", "sucesso");
          fecharModal();
          carregarNfesOwner();
        } else {
          showToast(data.error || "Erro ao registrar NFE", "erro");
        }
      } catch (err) {
        console.error("Erro ao salvar NFE:", err);
        showToast("Erro ao conectar com o servidor.", "erro");
      }
    });
  }

  if (btnFiltrar) {
    btnFiltrar.addEventListener("click", () => {
      carregarNfesOwner();
    });
  }

}

async function carregarNfesOwner() {
  if (!isUsuarioOwner()) return;

  const loja = document.getElementById("nfe-filtro-loja") ? document.getElementById("nfe-filtro-loja").value : "";
  const status = document.getElementById("nfe-filtro-status") ? document.getElementById("nfe-filtro-status").value : "";

  let url = `${API_BASE}/nfe?1=1`;
  if (loja) url += `&loja=${encodeURIComponent(loja)}`;
  if (status) url += `&status=${encodeURIComponent(status)}`;

  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const data = await res.json();
    nfeLista = data || [];
    renderizarNfesOwner();
  } catch (err) {
    console.error("Erro ao carregar NFEs:", err);
  }
}

function renderizarNfesOwner() {
  const tbody = document.getElementById("nfe-tabela-corpo");
  if (!tbody) return;

  let totalFaturado = 0;
  let countPendente = 0;
  let countConferido = 0;
  let countDivergente = 0;

  nfeLista.forEach(item => {
    const val = Number(item.valor) || 0;
    totalFaturado += val;
    if (item.status === "conferido") countConferido++;
    else if (item.status === "divergente") countDivergente++;
    else countPendente++;
  });

  const statTotal = document.getElementById("nfe-stat-total");
  const statPendente = document.getElementById("nfe-stat-pendente");
  const statConferido = document.getElementById("nfe-stat-conferido");
  const statDivergente = document.getElementById("nfe-stat-divergente");

  if (statTotal) statTotal.textContent = formatBRL(totalFaturado);
  if (statPendente) statPendente.textContent = countPendente;
  if (statConferido) statConferido.textContent = countConferido;
  if (statDivergente) statDivergente.textContent = countDivergente;

  if (nfeLista.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-8 text-center text-muted">Nenhuma nota fiscal registrada.</td></tr>`;
    return;
  }

  tbody.innerHTML = nfeLista.map(item => {
    const valFmt = formatBRL(item.valor);
    const dataFmt = item.dataEmissao ? item.dataEmissao.split('-').reverse().join('/') : '-';
    
    let statusBadge = `<span class="px-2.5 py-1 rounded-full text-xs font-extrabold bg-amber-500/20 text-amber-400 border border-amber-500/30 ">Pendente</span>`;
    if (item.status === "conferido") {
      statusBadge = `<span class="px-2.5 py-1 rounded-full text-xs font-extrabold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 ">Conferido</span>`;
    } else if (item.status === "divergente") {
      statusBadge = `<span class="px-2.5 py-1 rounded-full text-xs font-extrabold bg-rose-500/20 text-rose-400 border border-rose-500/30 ">Divergente</span>`;
    }

    return `
      <tr class="hover:bg-paper/50 transition">
        <td class="py-3 px-3 font-bold">${escapeHtml(item.loja)}</td>
        <td class="py-3 px-3">${escapeHtml(item.numeroNfe || 'S/N')}</td>
        <td class="py-3 px-3">${dataFmt}</td>
        <td class="py-3 px-3 font-extrabold">${valFmt}</td>
        <td class="py-3 px-3">${statusBadge}</td>
        <td class="py-3 px-3 text-muted">${escapeHtml(item.conferidoPor || '-')}</td>
        <td class="py-3 px-3 text-right space-x-1">
          ${item.status !== 'conferido' ? `<button onclick="atualizarStatusNfe('${item.id}', 'conferido')" title="Marcar como Conferido" class="px-2 py-1 bg-emerald-600/80 hover:bg-emerald-600 text-white rounded text-xs font-bold"><svg class="ico-svg" aria-hidden="true"><use href="#ico-check"></use></svg></button>` : ''}
          ${item.status !== 'divergente' ? `<button onclick="atualizarStatusNfe('${item.id}', 'divergente')" title="Marcar como Divergente" class="px-2 py-1 bg-rose-600/80 hover:bg-rose-600 text-white rounded text-xs font-bold"><svg class="ico-svg" aria-hidden="true"><use href="#ico-triangle-exclamation"></use></svg></button>` : ''}
          <button onclick="excluirNfe('${item.id}')" title="Excluir NFE" class="px-2 py-1 bg-surface-2 hover:bg-rose-950 text-muted hover:text-rose-400 rounded text-xs"><svg class="ico-svg" aria-hidden="true"><use href="#ico-trash"></use></svg></button>
        </td>
      </tr>
    `;
  }).join('');
}

async function atualizarStatusNfe(id, novoStatus) {
  const usuario = currentUser ? currentUser.nome : "Owner";
  try {
    const res = await fetch(`${API_BASE}/nfe/${id}/status?usuario=${encodeURIComponent(usuario)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: novoStatus, conferidoPor: usuario })
    });
    const data = await res.json();
    if (data.success) {
      showToast(`Status da NFE alterado para ${novoStatus}.`, "sucesso");
      carregarNfesOwner();
    } else {
      showToast(data.error || "Erro ao atualizar NFE", "erro");
    }
  } catch (err) {
    console.error("Erro ao atualizar NFE:", err);
    showToast("Erro ao conectar com o servidor.", "erro");
  }
}

async function excluirNfe(id) {
  if (!confirm("Deseja realmente excluir este registro de NFE?")) return;
  const usuario = currentUser ? currentUser.nome : "Owner";
  try {
    const res = await fetch(`${API_BASE}/nfe/${id}?usuario=${encodeURIComponent(usuario)}`, {
      method: "DELETE"
    });
    const data = await res.json();
    if (data.success) {
      showToast("Registro de NFE excluído.", "sucesso");
      carregarNfesOwner();
    } else {
      showToast(data.error || "Erro ao excluir NFE", "erro");
    }
  } catch (err) {
    console.error("Erro ao excluir NFE:", err);
    showToast("Erro ao conectar com o servidor.", "erro");
  }
}

window.atualizarStatusNfe = atualizarStatusNfe;
window.excluirNfe = excluirNfe;

document.addEventListener("DOMContentLoaded", () => {
  inicializarModuloNfeOwner();
});
