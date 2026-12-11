// src/controle.js
// Módulo "Controle de faturas": painel de faturas salvas × faltantes por instalação e
// acionamento avulso do robô de faturas (que roda no PC, pelo WhatsApp Web da Enel).
//
// Como funciona o acionamento:
//   1. Na página /controle o administrador pede "Buscar faturas agora" (todas ou uma instalação).
//      O pedido fica gravado na tabela robo_pedidos com status "pendente".
//   2. O agente que roda no PC (agente_faturas.py, com o API_TOKEN do robô) consulta
//      /api/robo/pedido-proximo a cada minuto, executa o robô e devolve o resultado.
//   3. Ao final de cada execução o robô envia o inventário das pastas (meses salvos no PC e a
//      lista de contas que a Enel oferece), usado no cálculo das faltantes.
//
// Regra de "faltante": todo mês entre a primeira fatura salva (no PC ou na plataforma) e o mês
// anterior ao atual que não está salvo em lugar nenhum. O mês atual aparece como "aguardando".

import path from "path";
import { query } from "./db.js";

const TZ = "America/Sao_Paulo";
const mesAtualBR = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit" }).format(d).slice(0, 7);
const somaMeses = (ym, n) => {
  const [a, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const semZeros = (c) => String(c || "").replace(/\D/g, "").replace(/^0+/, "");
const RX_MES = /^(20\d\d)-(0[1-9]|1[0-2])$/;
const AGENTE_ONLINE_MIN = 5;          // sem sinal há mais que isso = agente offline
const PEDIDO_TRAVADO_H = 4;            // execução sem notícia há mais que isso = erro
// data de corte: meses anteriores a ela não entram no controle de faltantes (CONTROLE_INICIO=AAAA-MM no Railway)
export const INICIO_CONTROLE = RX_MES.test(process.env.CONTROLE_INICIO || "") ? process.env.CONTROLE_INICIO : "2022-01";

// a fatura costuma ficar disponível alguns dias depois da leitura do medidor
export const PRAZO_EMISSAO_DIAS = /^\d+$/.test(process.env.FATURA_PRAZO_DIAS || "") ? Number(process.env.FATURA_PRAZO_DIAS) : 5;
export const hojeBR = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const horaBR = (d = new Date()) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
const somaDias = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + Math.round(n)); return d.toISOString().slice(0, 10); };
const difDias = (a, b) => Math.round((new Date(b + "T12:00:00Z") - new Date(a + "T12:00:00Z")) / 86400e3);
const difMeses = (a, b) => { const [y1, m1] = a.split("-").map(Number), [y2, m2] = b.split("-").map(Number); return (y2 - y1) * 12 + (m2 - m1); };
const dataISO = (t) => { const m = String(t || "").match(/(\d{2})\/(\d{2})\/(20\d\d)/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const mediana = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return NaN; const k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };

let tabelasOk = null;
export function garantirTabelas() {
  if (!tabelasOk) {
    tabelasOk = query(`
      CREATE TABLE IF NOT EXISTS robo_inventario (
        codigo         TEXT PRIMARY KEY,
        apelido        TEXT,
        titular        TEXT,
        distribuidora  TEXT,
        pasta          TEXT,
        meses          JSONB NOT NULL DEFAULT '[]',
        lista_enel     JSONB,
        lista_enel_em  TEXT,
        na_planilha    BOOLEAN DEFAULT TRUE,
        ultimo_status  TEXT,
        ultimo_obs     TEXT,
        atualizado_em  TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS robo_pedidos (
        id            SERIAL PRIMARY KEY,
        criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
        criado_por    TEXT,
        alvo          TEXT,
        modo          TEXT NOT NULL DEFAULT 'faltantes',
        status        TEXT NOT NULL DEFAULT 'pendente',
        iniciado_em   TIMESTAMPTZ,
        atualizado_em TIMESTAMPTZ,
        concluido_em  TIMESTAMPTZ,
        resultado     JSONB,
        log           TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_robo_pedidos_status ON robo_pedidos(status);
      ALTER TABLE robo_pedidos ADD COLUMN IF NOT EXISTS abortar BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE TABLE IF NOT EXISTS robo_agente (
        id          INTEGER PRIMARY KEY,
        visto_em    TIMESTAMPTZ,
        maquina     TEXT,
        versao      TEXT,
        executando  INTEGER,
        info        JSONB
      );`).catch((e) => { tabelasOk = null; throw e; });
  }
  return tabelasOk;
}

/* ------------------------------------------------------------------ cálculo do controle */
export function calcularControle({ instalacoes, faturas, inventario, mesAtual = mesAtualBR(), janela = 24, inicio = INICIO_CONTROLE,
                                   hoje = hojeBR(), prazo = PRAZO_EMISSAO_DIAS }) {
  const platMeses = new Map();     // instalacao_id -> Set(YYYY-MM)
  const leituras = new Map();      // instalacao_id -> [{ mes, data, dias }]
  for (const f of faturas) {
    if (!RX_MES.test(String(f.mes_key || ""))) continue;
    if (!platMeses.has(f.instalacao_id)) platMeses.set(f.instalacao_id, new Set());
    platMeses.get(f.instalacao_id).add(f.mes_key);
    const d = dataISO(f.leitura);
    if (d) {
      if (!leituras.has(f.instalacao_id)) leituras.set(f.instalacao_id, []);
      leituras.get(f.instalacao_id).push({ mes: f.mes_key, data: d, dias: Number(f.dias) || NaN });
    }
  }

  // previsão de leitura: última leitura conhecida + intervalo típico entre leituras da própria instalação
  const previsao = (instId) => {
    const ls = (leituras.get(instId) || []).sort((a, b) => a.data.localeCompare(b.data));
    if (!ls.length) return null;
    const ult = ls[ls.length - 1];
    const difs = [];
    for (let k = Math.max(1, ls.length - 6); k < ls.length; k++) {
      const meses = difMeses(ls[k - 1].mes, ls[k].mes);
      if (meses >= 1) difs.push(difDias(ls[k - 1].data, ls[k].data) / meses);
    }
    let intervalo = mediana(difs);
    if (!Number.isFinite(intervalo)) intervalo = mediana(ls.slice(-6).map((x) => x.dias));
    if (!Number.isFinite(intervalo)) intervalo = 30;
    intervalo = Math.min(35, Math.max(26, intervalo));
    // leitura prevista do mês m (posterior à última leitura) e a data a partir da qual a fatura deve existir
    const para = (m) => { const n = difMeses(ult.mes, m); const leit = somaDias(ult.data, intervalo * n); return { leitura: leit, disponivel: somaDias(leit, prazo) }; };
    return { ultima_leitura: ult.data, ultima_mes: ult.mes, intervalo: Math.round(intervalo * 10) / 10, para };
  };
  const inv = new Map(inventario.map((r) => [semZeros(r.codigo), r]));
  const usadosInv = new Set();
  const linhas = [];

  const montar = (base) => {
    const { codigo } = base;
    const r = inv.get(semZeros(codigo));
    if (r) usadosInv.add(semZeros(codigo));
    const pc = new Set((r?.meses || []).filter((m) => RX_MES.test(m)));
    const plat = base.instalacao_id ? (platMeses.get(base.instalacao_id) || new Set()) : new Set();
    const enel = new Set((r?.lista_enel || []).filter((m) => RX_MES.test(m)));
    const todos = new Set([...pc, ...plat]);
    const ordenados = [...todos].sort();
    const primeira = ordenados[0] || null, ultima = ordenados[ordenados.length - 1] || null;
    const faltantes = [], aguardando = [];
    const meses = {};
    const prev = base.instalacao_id ? previsao(base.instalacao_id) : null;
    const desde = primeira && primeira < inicio ? inicio : primeira;   // controle começa na data de corte
    let proxima = null;
    if (desde) {
      // vai até o mês da próxima leitura prevista (pode ser o mês seguinte ao atual)
      let ate = mesAtual;
      if (prev) { const p1 = prev.para(somaMeses(ultima, 1)); if (p1.leitura.slice(0, 7) > ate) ate = p1.leitura.slice(0, 7); }
      for (let m = desde; m <= ate; m = somaMeses(m, 1)) {
        const emPc = pc.has(m), emPlat = plat.has(m);
        let st;
        if (emPc && emPlat) st = "ok";
        else if (emPc) st = r ? "so_pc" : "ok";
        else if (emPlat) st = r ? "so_plataforma" : "ok";
        else if (prev && m > prev.ultima_mes) {
          // depois da última leitura conhecida: só é faltante quando a fatura já deveria ter saído
          const p = prev.para(m);
          if (p.disponivel <= hoje) { st = "faltante"; faltantes.push(m); }
          else { st = "aguardando"; aguardando.push({ mes: m, leitura_prevista: p.leitura, disponivel_em: p.disponivel }); }
        } else if (!prev && m >= mesAtual) { st = "aguardando"; aguardando.push({ mes: m, leitura_prevista: null, disponivel_em: null }); }
        else { st = "faltante"; faltantes.push(m); }
        if (m <= mesAtual) meses[m] = st;
      }
      if (prev) {
        const prox = somaMeses(prev.ultima_mes, 1);
        proxima = { mes: prox, ...prev.para(prox) };
      }
    }
    const disponiveis = faltantes.filter((m) => enel.has(m));
    const pendEnvio = base.na_plataforma ? [...pc].filter((m) => !plat.has(m)).sort() : [];
    let situacao = "em_dia";
    if (!primeira) situacao = "sem_faturas";
    else if (faltantes.length) situacao = "faltantes";
    else if (aguardando.length) situacao = "aguardando";
    return {
      ...base,
      codigo_sem_zeros: semZeros(codigo),
      no_pc: !!r, pasta: r?.pasta || null, na_planilha: r ? r.na_planilha !== false : false,
      inventario_em: r?.atualizado_em || null, lista_enel_em: r?.lista_enel_em || null,
      ultimo_status: r?.ultimo_status || null, ultimo_obs: r?.ultimo_obs || null,
      primeira, ultima, salvas: todos.size, qtd_pc: pc.size, qtd_plataforma: plat.size,
      faltantes, disponiveis_enel: disponiveis, pendentes_envio: pendEnvio,
      aguardando, ultima_leitura: prev?.ultima_leitura || null, intervalo_leitura: prev?.intervalo || null,
      proxima_leitura: proxima?.leitura || null, proxima_disponivel_em: proxima?.disponivel || null,
      situacao, meses,
    };
  };

  for (const i of instalacoes) {
    linhas.push(montar({
      instalacao_id: i.id, titular_id: i.titular_id, titular: i.titular_nome, codigo: i.codigo,
      apelido: i.apelido, distribuidora: i.distribuidora, na_plataforma: true,
    }));
  }
  // pastas do PC cuja instalação ainda não foi cadastrada na plataforma
  for (const r of inventario) {
    if (usadosInv.has(semZeros(r.codigo))) continue;
    linhas.push(montar({
      instalacao_id: null, titular_id: null, titular: r.titular || "(não cadastrado)", codigo: semZeros(r.codigo),
      apelido: r.apelido, distribuidora: r.distribuidora, na_plataforma: false,
    }));
  }
  linhas.sort((a, b) => (a.titular || "").localeCompare(b.titular || "", "pt-BR") || a.codigo.localeCompare(b.codigo));

  const colunas = [];
  for (let k = janela - 1; k >= 0; k--) colunas.push(somaMeses(mesAtual, -k));
  const soma = (f) => linhas.reduce((s, l) => s + f(l), 0);
  return {
    mes_atual: mesAtual, hoje, prazo_emissao_dias: prazo, inicio_controle: inicio, colunas, linhas,
    totais: {
      instalacoes: linhas.length,
      salvas: soma((l) => l.salvas),
      faltantes: soma((l) => l.faltantes.length),
      instalacoes_com_faltantes: linhas.filter((l) => l.faltantes.length).length,
      disponiveis_enel: soma((l) => l.disponiveis_enel.length),
      pendentes_envio: soma((l) => l.pendentes_envio.length),
      em_dia: linhas.filter((l) => l.situacao === "em_dia" || l.situacao === "aguardando").length,
      sem_inventario: linhas.filter((l) => !l.no_pc).length,
    },
  };
}

async function dadosControle(usuario) {
  await garantirTabelas();
  const [i, f, inv] = await Promise.all([
    query(`SELECT i.id, i.titular_id, i.codigo, i.apelido, i.distribuidora, t.nome AS titular_nome
             FROM instalacoes i JOIN titulares t ON t.id = i.titular_id ORDER BY t.nome, i.codigo`),
    query(`SELECT instalacao_id, mes_key, leitura, dias FROM faturas WHERE mes_key ~ '^20[0-9]{2}-[0-9]{2}$'`),
    query(`SELECT * FROM robo_inventario`),
  ]);
  let instalacoes = i.rows, inventario = inv.rows;
  if (!usuario?.admin) {
    const ok = usuario?.titulares || new Set();
    instalacoes = instalacoes.filter((x) => ok.has(Number(x.titular_id)));
    const codigos = new Set(instalacoes.map((x) => semZeros(x.codigo)));
    inventario = inventario.filter((r) => codigos.has(semZeros(r.codigo)));   // nada de pastas soltas
  }
  return calcularControle({ instalacoes, faturas: f.rows, inventario });
}

/* ------------------------------------------------------------------ agente / pedidos */
async function estadoAgente() {
  await garantirTabelas();
  // execuções sem notícia há muito tempo viram erro (PC desligado no meio, por exemplo)
  await query(`UPDATE robo_pedidos SET status='erro', concluido_em=now(),
                 log = COALESCE(log,'') || E'\n[plataforma] sem notícias do agente há mais de ${PEDIDO_TRAVADO_H} h; execução encerrada.'
               WHERE status='em_execucao' AND COALESCE(atualizado_em, iniciado_em) < now() - interval '${PEDIDO_TRAVADO_H} hours'`);
  const a = (await query(`SELECT * FROM robo_agente WHERE id=1`)).rows[0] || null;
  const online = !!(a?.visto_em && Date.now() - new Date(a.visto_em).getTime() < AGENTE_ONLINE_MIN * 60e3);
  return { online, visto_em: a?.visto_em || null, maquina: a?.maquina || null, versao: a?.versao || null,
           executando: a?.executando || null };
}

async function listarPedidos(limite = 15) {
  const { rows } = await query(`SELECT id, criado_em, criado_por, alvo, modo, status, iniciado_em, atualizado_em,
                                       concluido_em, resultado, abortar, right(COALESCE(log,''), 4000) AS log
                                  FROM robo_pedidos ORDER BY id DESC LIMIT $1`, [limite]);
  return rows;
}

async function heartbeat(body = {}) {
  await query(`INSERT INTO robo_agente (id, visto_em, maquina, versao, executando, info)
               VALUES (1, now(), $1, $2, $3, $4)
               ON CONFLICT (id) DO UPDATE SET visto_em=now(), maquina=EXCLUDED.maquina, versao=EXCLUDED.versao,
                 executando=EXCLUDED.executando, info=EXCLUDED.info`,
    [String(body.maquina || "").slice(0, 80) || null, String(body.versao || "").slice(0, 30) || null,
     Number.isInteger(body.executando) ? body.executando : null, body.info ? JSON.stringify(body.info) : null]);
}

/* ------------------------------------------------------------------ busca automática programada */
// Uma vez por dia (FATURAS_ROBO_HORARIO, padrão 09:20 de Brasília) a plataforma olha as faturas devidas
// (faltantes cuja data prevista de emissão já passou) e, se houver, põe na fila um pedido só com essas
// instalações. Nada devido = nenhuma conversa com a Enel. FATURAS_AGENDAMENTO=nao desliga.
export const HORARIO_BUSCA = /^\d{2}:\d{2}$/.test(process.env.FATURAS_ROBO_HORARIO || "") ? process.env.FATURAS_ROBO_HORARIO : "09:20";
const agendamentoLigado = () => !/^(nao|não|false|0)$/i.test(process.env.FATURAS_AGENDAMENTO || "");

// instalações que o robô (WhatsApp da Enel) consegue buscar e que têm fatura devida
// (Enel, na planilha do robô; meses recentes ou que a Enel ainda lista no WhatsApp)
function devidasParaRobo(dados) {
  const corte = somaMeses(dados.mes_atual, -13);
  return dados.linhas
    .filter((l) => !/energisa/i.test(l.distribuidora || "") && (l.no_pc ? l.na_planilha : /enel/i.test(l.distribuidora || "")))
    .map((l) => ({ ...l, faltantes: l.faltantes.filter((m) => m >= corte || l.disponiveis_enel.includes(m)) }))
    .filter((l) => l.faltantes.length);
}

let ultimoDiaAgendado = null;
export async function rodarAgendamento({ forcar = false } = {}) {
  await garantirTabelas();
  const hoje = hojeBR();
  if (!forcar && (ultimoDiaAgendado === hoje || horaBR() < HORARIO_BUSCA)) return null;
  const ja = await query(`SELECT id FROM robo_pedidos WHERE criado_por='agendamento'
                            AND (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = $1::date LIMIT 1`, [hoje]);
  if (ja.rows.length && !forcar) { ultimoDiaAgendado = hoje; return null; }
  const dados = await dadosControle({ admin: true });
  const alvo = devidasParaRobo(dados).map((l) => l.codigo_sem_zeros);
  ultimoDiaAgendado = hoje;
  if (!alvo.length) { console.log("[controle] agendamento: nenhuma fatura devida hoje; o robô não vai rodar."); return { criado: false, alvo }; }
  const aberto = await query(`SELECT id FROM robo_pedidos WHERE status IN ('pendente','em_execucao') LIMIT 1`);
  if (aberto.rows.length) { console.log("[controle] agendamento: já há pedido na fila/em execução."); return { criado: false, alvo }; }
  const { rows } = await query(`INSERT INTO robo_pedidos (criado_por, alvo, modo) VALUES ('agendamento', $1, 'faltantes') RETURNING id`, [alvo.join(",")]);
  console.log(`[controle] agendamento: pedido ${rows[0].id} para ${alvo.join(", ")}`);
  return { criado: true, pedido: rows[0].id, alvo };
}

function iniciarAgendamento() {
  if (!agendamentoLigado()) { console.log("[controle] busca automática de faturas desligada"); return; }
  console.log(`[controle] busca automática de faturas: todo dia às ${HORARIO_BUSCA} (Brasília), só se houver fatura devida`);
  const tick = () => rodarAgendamento().catch((e) => console.error("[controle] agendamento:", e.message));
  setInterval(tick, 5 * 60 * 1000).unref?.();
  setTimeout(tick, 30 * 1000);
}

/* ------------------------------------------------------------------ rotas */
export function instalarControle(app, { publicDir }) {
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error("[controle]", e); res.status(500).json({ erro: req.usuario?.admin ? (e.message || "Erro interno") : "Erro interno. Tente novamente." });
  });
  const soAdmin = (req, res, next) => (req.usuario?.admin ? next() : res.status(403).json({ erro: "Acesso restrito ao administrador." }));
  garantirTabelas().then(iniciarAgendamento).catch((e) => console.error("[controle] falha ao criar tabelas:", e.message));

  app.get(["/controle", "/controle.html"], (req, res) => res.sendFile(path.join(publicDir, "controle.html")));

  // painel (qualquer usuário logado; usuário comum vê só os titulares liberados)
  app.get("/api/controle/faturas", wrap(async (req, res) => {
    const dados = await dadosControle(req.usuario);
    res.json({ ...dados, admin: !!req.usuario?.admin });
  }));

  app.get("/api/controle/robo", soAdmin, wrap(async (req, res) => {
    const dados = await dadosControle({ admin: true });
    const devidas = devidasParaRobo(dados);
    const proximas = dados.linhas.filter((l) => !/energisa/i.test(l.distribuidora || "") && l.proxima_disponivel_em && !l.faltantes.length)
      .map((l) => ({ codigo: l.codigo_sem_zeros, apelido: l.apelido, disponivel_em: l.proxima_disponivel_em }))
      .sort((a, b) => a.disponivel_em.localeCompare(b.disponivel_em));
    res.json({ agente: await estadoAgente(), pedidos: await listarPedidos(),
      agendamento: { ligado: agendamentoLigado(), horario: HORARIO_BUSCA, prazo_emissao_dias: PRAZO_EMISSAO_DIAS,
        devidas: devidas.map((l) => ({ codigo: l.codigo_sem_zeros, apelido: l.apelido, faltantes: l.faltantes })),
        proxima: proximas[0] || null } });
  }));

  // plano para o robô: o que já é devido e o que ainda aguarda leitura/emissão (não deve ser pedido à Enel)
  app.get("/api/robo/plano", soAdmin, wrap(async (req, res) => {
    const dados = await dadosControle({ admin: true });
    res.json({ hoje: dados.hoje, prazo_emissao_dias: dados.prazo_emissao_dias,
      instalacoes: dados.linhas.map((l) => ({ codigo: l.codigo_sem_zeros, faltantes: l.faltantes, aguardando: l.aguardando,
        ultima_leitura: l.ultima_leitura, proxima_leitura: l.proxima_leitura, proxima_disponivel_em: l.proxima_disponivel_em })) });
  }));

  // pedido avulso: { alvo: "66444691" | null (todas), modo: "faltantes" | "varredura" }
  app.post("/api/controle/pedidos", soAdmin, wrap(async (req, res) => {
    await garantirTabelas();
    const alvo = req.body?.alvo ? semZeros(req.body.alvo) : null;
    const modo = req.body?.modo === "varredura" ? "varredura" : "faltantes";
    const aberto = await query(`SELECT id, status FROM robo_pedidos WHERE status IN ('pendente','em_execucao')
                                  AND COALESCE(alvo,'') = COALESCE($1,'') AND modo = $2 LIMIT 1`, [alvo, modo]);
    if (aberto.rows.length) {
      return res.status(409).json({ erro: `Já existe um pedido igual ${aberto.rows[0].status === "pendente" ? "na fila" : "em execução"} (nº ${aberto.rows[0].id}).` });
    }
    const { rows } = await query(`INSERT INTO robo_pedidos (criado_por, alvo, modo) VALUES ($1,$2,$3) RETURNING *`,
      [req.usuario?.nome || req.usuario?.usuario || "admin", alvo, modo]);
    const ag = await estadoAgente();
    res.status(201).json({ pedido: rows[0], agente: ag,
      aviso: ag.online ? null : "O agente do PC está offline: o pedido fica na fila e roda quando o computador for ligado." });
  }));

  app.delete("/api/controle/pedidos/:id", soAdmin, wrap(async (req, res) => {
    // na fila: cancela; "executando" sem notícias há mais de 10 min: encerra (o agente não está mais nele)
    const { rowCount } = await query(`UPDATE robo_pedidos SET status='cancelado', concluido_em=now()
                                       WHERE id=$1 AND (status='pendente' OR (status='em_execucao'
                                         AND COALESCE(atualizado_em, iniciado_em) < now() - interval '10 minutes'))`, [req.params.id]);
    if (!rowCount) return res.status(409).json({ erro: "Este pedido está rodando agora no PC e não pode ser cancelado por aqui." });
    res.json({ ok: true });
  }));

  /* ---- usado pelo agente do PC (API_TOKEN = perfil de administrador) ---- */
  app.post("/api/robo/heartbeat", soAdmin, wrap(async (req, res) => {
    await garantirTabelas(); await heartbeat(req.body);
    res.json({ ok: true });
  }));

  app.post("/api/robo/pedido-proximo", soAdmin, wrap(async (req, res) => {
    await garantirTabelas(); await heartbeat(req.body);
    // o agente só pede o próximo quando está livre: execução que ficou "em andamento" foi interrompida
    // (PC desligado/suspenso, janela do agente fechada ou sem internet no fim)
    await query(`UPDATE robo_pedidos SET status='erro', concluido_em=now(),
                   resultado = COALESCE(resultado, '{}'::jsonb) || '{"erro":"Execução interrompida no PC (computador suspenso, agente fechado ou sem internet). Peça de novo."}'::jsonb,
                   log = COALESCE(log,'') || E'\n[plataforma] execução interrompida; o agente voltou a pedir trabalho sem concluir este pedido.'
                 WHERE status='em_execucao'`);
    const { rows } = await query(`
      UPDATE robo_pedidos SET status='em_execucao', iniciado_em=now(), atualizado_em=now()
       WHERE id = (SELECT id FROM robo_pedidos WHERE status='pendente' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, alvo, modo, criado_em, criado_por`);
    res.json({ pedido: rows[0] || null });
  }));

  // abortar: na fila = cancela na hora; em execução = avisa o agente, que encerra o robô em até ~30 s
  app.post("/api/controle/pedidos/:id/abortar", soAdmin, wrap(async (req, res) => {
    await garantirTabelas();
    const fila = await query(`UPDATE robo_pedidos SET status='cancelado', concluido_em=now()
                               WHERE id=$1 AND status='pendente'`, [req.params.id]);
    if (fila.rowCount) return res.json({ ok: true, mensagem: "Pedido retirado da fila." });
    const exec = await query(`UPDATE robo_pedidos SET abortar=TRUE,
                                log = COALESCE(log,'') || E'\n[plataforma] abortar solicitado por ' || $2 || ' em ' || to_char(now() AT TIME ZONE 'America/Sao_Paulo','DD/MM HH24:MI')
                               WHERE id=$1 AND status='em_execucao' RETURNING id`,
      [req.params.id, req.usuario?.nome || req.usuario?.usuario || "admin"]);
    if (!exec.rowCount) return res.status(409).json({ erro: "Este pedido não está na fila nem em execução." });
    res.json({ ok: true, mensagem: "Pedido de abortar enviado: o agente do PC encerra o robô em até 30 segundos." });
  }));

  const avisosVerif = new Map(); // pedido -> linhas de "palavra de verificação" já avisadas no app
  app.post("/api/robo/pedidos/:id/progresso", soAdmin, wrap(async (req, res) => {
    const { rows } = await query(`UPDATE robo_pedidos SET atualizado_em=now(), log=$2 WHERE id=$1 AND status='em_execucao'
                                   RETURNING abortar`, [req.params.id, String(req.body?.log || "").slice(-20000)]);
    await heartbeat({ ...req.body, executando: Number(req.params.id) });
    // a Enel pediu a palavra de verificação: avisa no iPhone para alguém digitar no WhatsApp do PC
    const pedidas = String(req.body?.log || "").split("\n").filter((l) => /aguardando você digitar a palavra/i.test(l));
    if (!avisosVerif.has(req.params.id)) avisosVerif.set(req.params.id, new Set());
    const vistos = avisosVerif.get(req.params.id);
    const novas = pedidas.filter((l) => !vistos.has(l));
    novas.forEach((l) => vistos.add(l));
    if (novas.length && globalThis.__notificar) {
      globalThis.__notificar("robo", { titulo: "Robô: digite a palavra de verificação",
        corpo: "A Enel pediu a palavra na conversa do WhatsApp do PC. O robô espera até 10 minutos.",
        url: "/app#robo", tag: "robo-verif-" + req.params.id }).catch(() => null);
    }
    res.json({ ok: true, abortar: !!rows[0]?.abortar });
  }));

  app.post("/api/robo/pedidos/:id/concluir", soAdmin, wrap(async (req, res) => {
    const st = ["concluido", "erro", "abortado"].includes(req.body?.status) ? req.body.status : "erro";
    await query(`UPDATE robo_pedidos SET status=$2, concluido_em=now(), atualizado_em=now(), resultado=$3,
                   log=COALESCE($4, log) WHERE id=$1`,
      [req.params.id, st, req.body?.resultado ? JSON.stringify(req.body.resultado) : null,
       req.body?.log ? String(req.body.log).slice(-20000) : null]);
    await heartbeat({ ...req.body, executando: null });
    avisosVerif.delete(req.params.id);
    // resumo da execução no app do iPhone (sem aviso quando terminou sem nada novo)
    const r = req.body?.resultado || {};
    const arqs = (r.arquivos || r.baixadas || r.faturas || []).map((x) => typeof x === "string" ? x : (x.arquivo || x.mes || ""));
    if (globalThis.__notificar && (arqs.length || st !== "concluido")) {
      globalThis.__notificar("robo", {
        titulo: st === "concluido" ? `Robô: ${arqs.length} fatura(s) baixada(s)` : st === "abortado" ? "Robô: execução abortada" : "Robô: a busca terminou com erro",
        corpo: st === "concluido" ? arqs.slice(0, 5).join(", ") : String(r.erro || "Veja o registro na aba Robô.").slice(0, 200),
        url: "/app#robo", tag: "robo-fim-" + req.params.id }).catch(() => null);
    }
    res.json({ ok: true });
  }));

  // inventário das pastas do PC: { instalacoes: [{ codigo, apelido, titular, distribuidora, pasta, meses[],
  //   lista_enel[], lista_enel_em, na_planilha, ultimo_status, ultimo_obs }] }
  app.post("/api/robo/inventario", soAdmin, wrap(async (req, res) => {
    await garantirTabelas();
    const lista = Array.isArray(req.body?.instalacoes) ? req.body.instalacoes : [];
    const mes = (a) => (Array.isArray(a) ? [...new Set(a.map(String).filter((m) => RX_MES.test(m)))].sort() : null);
    let n = 0;
    for (const x of lista) {
      const cod = semZeros(x.codigo);
      if (!cod) continue;
      await query(`
        INSERT INTO robo_inventario (codigo, apelido, titular, distribuidora, pasta, meses, lista_enel, lista_enel_em,
                                     na_planilha, ultimo_status, ultimo_obs, atualizado_em)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
        ON CONFLICT (codigo) DO UPDATE SET apelido=EXCLUDED.apelido, titular=EXCLUDED.titular,
          distribuidora=EXCLUDED.distribuidora, pasta=EXCLUDED.pasta, meses=EXCLUDED.meses,
          lista_enel=COALESCE(EXCLUDED.lista_enel, robo_inventario.lista_enel),
          lista_enel_em=COALESCE(EXCLUDED.lista_enel_em, robo_inventario.lista_enel_em),
          na_planilha=EXCLUDED.na_planilha,
          ultimo_status=COALESCE(EXCLUDED.ultimo_status, robo_inventario.ultimo_status),
          ultimo_obs=COALESCE(EXCLUDED.ultimo_obs, robo_inventario.ultimo_obs),
          atualizado_em=now()`,
        [cod, x.apelido || null, x.titular || null, x.distribuidora || null, x.pasta || null,
         JSON.stringify(mes(x.meses) || []), mes(x.lista_enel) ? JSON.stringify(mes(x.lista_enel)) : null,
         x.lista_enel_em || null, x.na_planilha !== false, x.ultimo_status || null,
         x.ultimo_obs ? String(x.ultimo_obs).slice(0, 500) : null]);
      n++;
    }
    res.json({ ok: true, instalacoes: n });
  }));
}
