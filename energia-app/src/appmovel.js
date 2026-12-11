// src/appmovel.js
// App para iPhone (app web instalável / PWA): página /app, manifesto, service worker, ícones
// e notificações push (Web Push, funciona no iPhone com iOS 16.4+ depois de "Adicionar à Tela de Início").
//
// Eventos que geram notificação (cada aparelho escolhe quais quer receber):
//   usinas  - status do relatório diário com anomalia/atenção (só administradores)
//   faturas - fatura nova importada na plataforma (administradores e usuários com acesso ao titular)
//   robo    - robô pedindo a palavra de verificação da Enel e fim de cada execução (só administradores)
//
// As chaves VAPID são geradas na primeira execução e guardadas no banco (tabela app_config).
// Podem ser fixadas pelas variáveis VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY. VAPID_SUBJECT opcional.

import path from "path";
import { query } from "./db.js";
import { ICONE_180, ICONE_512 } from "./icones.js";

const EVENTOS = ["usinas", "faturas", "robo"];
let webpush = null;          // carregado sob demanda (se o pacote faltar, o app funciona sem push)
let chaves = null;
let iniciando = null;

function iniciar() {
  if (!iniciando) {
    iniciando = (async () => {
      await query(`
        CREATE TABLE IF NOT EXISTS app_config (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS push_assinaturas (
          id           SERIAL PRIMARY KEY,
          endpoint     TEXT UNIQUE NOT NULL,
          assinatura   JSONB NOT NULL,
          usuario      TEXT,
          usuario_id   INTEGER,
          admin        BOOLEAN NOT NULL DEFAULT FALSE,
          titulares    JSONB NOT NULL DEFAULT '[]',
          eventos      JSONB NOT NULL DEFAULT '["usinas","faturas","robo"]',
          aparelho     TEXT,
          criado_em    TIMESTAMPTZ NOT NULL DEFAULT now(),
          ultimo_envio TIMESTAMPTZ,
          falhas       INTEGER NOT NULL DEFAULT 0
        );`);
      try {
        webpush = (await import("web-push")).default;
      } catch (e) {
        console.warn("[app] pacote web-push indisponível; notificações desligadas:", e.message);
        return;
      }
      if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        chaves = { publicKey: process.env.VAPID_PUBLIC_KEY.trim(), privateKey: process.env.VAPID_PRIVATE_KEY.trim() };
      } else {
        const { rows } = await query("SELECT valor FROM app_config WHERE chave='vapid'");
        if (rows.length) chaves = JSON.parse(rows[0].valor);
        else {
          chaves = webpush.generateVAPIDKeys();
          await query("INSERT INTO app_config (chave, valor) VALUES ('vapid', $1) ON CONFLICT (chave) DO NOTHING", [JSON.stringify(chaves)]);
          const { rows: r2 } = await query("SELECT valor FROM app_config WHERE chave='vapid'");
          chaves = JSON.parse(r2[0].valor);
        }
      }
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:contato@leriosilva.com.br", chaves.publicKey, chaves.privateKey);
      console.log("[app] notificações push prontas");
    })().catch((e) => { console.error("[app] falha ao iniciar:", e.message); iniciando = null; });
  }
  return iniciando;
}

/* ------------------------------------------------------------------ envio */
// titulares: lista de titular_id a que o aviso se refere (usuários comuns só recebem se tiverem acesso);
// null = aviso só para administradores
export async function notificar(evento, { titulo, corpo, url = "/app", titulares = null, tag } = {}) {
  try {
    await iniciar();
    if (!webpush || !chaves) return 0;
    // permissões lidas AGORA do cadastro de usuários (e não as gravadas quando o aparelho assinou):
    // usuário desativado deixa de receber, e quem perdeu um titular deixa de receber avisos dele
    const { rows } = await query(`
      SELECT s.id, s.endpoint, s.assinatura, s.usuario, s.usuario_id, u.ativo, u.perfil,
             COALESCE((SELECT json_agg(ut.titular_id) FROM usuario_titulares ut WHERE ut.usuario_id = s.usuario_id), '[]') AS tit_atuais
        FROM push_assinaturas s LEFT JOIN usuarios u ON u.id = s.usuario_id
       WHERE s.eventos ? $1`, [evento]);
    const envAdmin = process.env.APP_USER && process.env.APP_PASSWORD;
    const alvo = [];
    for (const s of rows) {
      let admin = false, tits = [];
      if (Number(s.usuario_id) === 0) admin = !!envAdmin && s.usuario === process.env.APP_USER;   // administrador principal
      else if (s.ativo === true) { admin = s.perfil === "admin"; tits = (s.tit_atuais || []).map(Number); }
      if (!admin && !tits.length && s.ativo !== true) {           // usuário removido/desativado: apaga a assinatura
        await query("DELETE FROM push_assinaturas WHERE id=$1", [s.id]); continue;
      }
      if (admin || (Array.isArray(titulares) && titulares.some((t) => tits.includes(Number(t))))) alvo.push(s);
    }
    const carga = JSON.stringify({ titulo, corpo, url, tag: tag || evento });
    let ok = 0;
    await Promise.all(alvo.map(async (s) => {
      try {
        await webpush.sendNotification(s.assinatura, carga, { TTL: 12 * 3600, urgency: evento === "robo" ? "high" : "normal" });
        ok++;
        await query("UPDATE push_assinaturas SET ultimo_envio=now(), falhas=0 WHERE id=$1", [s.id]);
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await query("DELETE FROM push_assinaturas WHERE id=$1", [s.id]);
        else await query("UPDATE push_assinaturas SET falhas=falhas+1 WHERE id=$1", [s.id]);
        console.warn("[app] push falhou:", e.statusCode || "", e.body || e.message);
      }
    }));
    return ok;
  } catch (e) {
    console.error("[app] notificar:", e.message);
    return 0;
  }
}

/* ------------------------------------------------------------------ arquivos do app */
const MANIFESTO = {
  id: "/app",
  name: "Energia · Lério & Silva",
  short_name: "Energia L&S",
  description: "Usinas solares, controle de faturas de energia e robô de busca de faturas.",
  lang: "pt-BR",
  start_url: "/app",
  scope: "/",
  display: "standalone",
  orientation: "portrait",
  background_color: "#eef1f9",
  theme_color: "#1a2456",
  icons: [
    { src: "/icone-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icone-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
};

export function instalarAppMovel(app, { publicDir }) {
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error("[app]", e); res.status(500).json({ erro: req.usuario?.admin ? (e.message || "Erro interno") : "Erro interno. Tente novamente." });
  });
  iniciar();
  globalThis.__notificar = notificar;   // usado pelos módulos de usinas, faturas e robô

  const png = (b64) => { const buf = Buffer.from(b64, "base64"); return (req, res) => res.set({ "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" }).send(buf); };
  app.get("/apple-touch-icon.png", png(ICONE_180));
  app.get("/apple-touch-icon-precomposed.png", png(ICONE_180));
  app.get(["/icone-192.png", "/icone-512.png"], png(ICONE_512));
  app.get("/manifest.webmanifest", (req, res) => res.type("application/manifest+json").send(JSON.stringify(MANIFESTO)));
  app.get("/sw.js", (req, res) => res.set({ "Content-Type": "application/javascript", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" })
    .sendFile(path.join(publicDir, "sw.js")));
  app.get(["/app", "/app.html"], (req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(publicDir, "app.html")));

  /* ---- notificações ---- */
  app.get("/api/push/chave", wrap(async (req, res) => {
    await iniciar();
    res.json({ ativo: !!(webpush && chaves), publica: chaves?.publicKey || null, eventos: EVENTOS });
  }));

  app.get("/api/push/minha", wrap(async (req, res) => {
    await iniciar();
    const { rows } = await query("SELECT eventos FROM push_assinaturas WHERE endpoint=$1", [String(req.query.endpoint || "")]);
    res.json({ assinada: !!rows.length, eventos: rows[0]?.eventos || EVENTOS });
  }));

  app.post("/api/push/assinar", wrap(async (req, res) => {
    await iniciar();
    const a = req.body?.assinatura;
    if (!a?.endpoint || !a?.keys?.p256dh || !a?.keys?.auth) return res.status(400).json({ erro: "Assinatura inválida." });
    const u = req.usuario || {};
    const eventos = (Array.isArray(req.body?.eventos) ? req.body.eventos : EVENTOS).filter((e) => EVENTOS.includes(e));
    await query(`INSERT INTO push_assinaturas (endpoint, assinatura, usuario, usuario_id, admin, titulares, eventos, aparelho)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                 ON CONFLICT (endpoint) DO UPDATE SET assinatura=EXCLUDED.assinatura, usuario=EXCLUDED.usuario,
                   usuario_id=EXCLUDED.usuario_id, admin=EXCLUDED.admin, titulares=EXCLUDED.titulares,
                   eventos=EXCLUDED.eventos, aparelho=EXCLUDED.aparelho, falhas=0`,
      [a.endpoint, JSON.stringify(a), u.usuario || null, Number.isInteger(u.id) ? u.id : null, !!u.admin,
       JSON.stringify([...(u.titulares || [])].map(Number)), JSON.stringify(eventos),
       String(req.headers["user-agent"] || "").slice(0, 200)]);
    res.json({ ok: true, eventos });
  }));

  app.post("/api/push/cancelar", wrap(async (req, res) => {
    await iniciar();
    await query("DELETE FROM push_assinaturas WHERE endpoint=$1", [String(req.body?.endpoint || "")]);
    res.json({ ok: true });
  }));

  app.post("/api/push/teste", wrap(async (req, res) => {
    await iniciar();
    if (!webpush || !chaves) return res.status(503).json({ erro: "Notificações indisponíveis no servidor." });
    const { rows } = await query("SELECT id, assinatura FROM push_assinaturas WHERE endpoint=$1", [String(req.body?.endpoint || "")]);
    if (!rows.length) return res.status(404).json({ erro: "Este aparelho ainda não ativou as notificações." });
    await webpush.sendNotification(rows[0].assinatura, JSON.stringify({
      titulo: "Notificações ativadas", corpo: "Você vai receber aqui os avisos das usinas, das faturas e do robô.", url: "/app", tag: "teste" }), { TTL: 600 });
    res.json({ ok: true });
  }));
}
