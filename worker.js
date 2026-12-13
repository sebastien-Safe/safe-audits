/* ==========================================================================
   Audits gratuits S@FE — Worker Cloudflare (remplace les Edge Functions
   send-audit-email / create-lead de Supabase).

   POST /api/send-audit  { to_email, to_name, params, consent_contact, consent_date }
     Envoie toujours le rapport au visiteur (Brevo), à la seule adresse saisie.
     Si consent_contact === true (case non pré-cochée, RGPD 6.1.a), le rapport
     contient en plus un lien de confirmation (double opt-in, 7 jours). Aucune
     notification interne à ce stade : rien n'arrive à contact@.
   POST /api/confirm-contact  { t }
     Appelé par la page confirmer-contact.html quand le titulaire de l'adresse
     clique « Je confirme ». Le jeton est déchiffré et vérifié (date limite),
     puis la notification part à contact@ avec les deux dates : case cochée et
     confirmation. C'est le seul enregistrement (conservé 3 ans après le dernier
     contact). Sans confirmation : rien n'est conservé, aucune relance.
   Le jeton est chiffré (AES-GCM, clé tirée de OPTIN_SECRET) et placé après le
   « # » du lien : il n'est jamais envoyé au serveur dans l'URL ni journalisé.
   Aucune donnée n'est stockée par le Worker. Le contenu libre (rows,
   recommandations, nom…) est borné et ses liens neutralisés, pour éviter tout
   usage du formulaire comme relais d'envoi.

   Secrets / variables (wrangler) :
     BREVO              secret   clé API Brevo (wrangler secret put BREVO)
     TURNSTILE_SECRET   secret   clé secrète du widget Turnstile (anti-robot)
     OPTIN_SECRET       secret   clé de chiffrement des liens de confirmation
                                 (openssl rand -base64 32 | npx wrangler secret put OPTIN_SECRET)
     NOTIFY_EMAIL    var      destinataire de la notification (défaut ci-dessous)
   Bindings facultatifs (anti-abus) : RL_IP, RL_EMAIL (Rate Limiting).
   ========================================================================== */

// Une seule adresse, sans virgule, point-virgule ni espace (pas de liste de destinataires).
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
const CONTACT = "contact@safe-digitalisation.fr";
const POLITIQUE = "https://www.safe-digitalisation.fr/informations-legales.html#confidentialite";
const SENDER = { email: CONTACT, name: "S@FE Safe Digitalisation" };
// Libellés des diagnostics : fixés côté serveur (le client n'envoie que l'identifiant).
const MISSIONS = {
  rgpd: "RGPD", seo: "SEO Local", geo: "GEO / Référencement IA",
  ia: "Usages de l’IA", cyber: "Cybersécurité", social: "Réseaux sociaux",
};
const HEX = /^#[0-9a-fA-F]{6}$/;
const OPTIN_DAYS = 7;
const CONFIRM_PAGE = "https://audits.safe-digitalisation.fr/core/audit/confirmer-contact.html";
const color = (v, d) => (typeof v === "string" && HEX.test(v) ? v : d);
const DEFAULT_NOTIFY = "contact@safe-digitalisation.fr";
const ALLOWED_ORIGINS = new Set(["https://audits.safe-digitalisation.fr"]);
const MAX_BODY = 64 * 1024;

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function rgpdHtml(p) {
  const st = 'style="margin:0 0 6px;font-size:11px;color:#1e40af;line-height:1.5"';
  const a = (href, txt) => `<a href="${href}" style="color:#1e40af">${txt}</a>`;
  const retrait = a(`mailto:${CONTACT}?subject=${encodeURIComponent("Retrait de mon consentement")}`, CONTACT);
  const corps = p.consent
    ? `<p ${st}><strong>Contact :</strong> le ${esc(p.consent_le)}, la case « J'accepte que S@FE me contacte à propos de mon diagnostic » a été cochée avec cette adresse.
  Pour valider cette demande, confirmez-la avec le bouton ci-dessous (lien valable ${OPTIN_DAYS} jours).
  Sans confirmation, S@FE ne conserve pas vos coordonnées et ne vous contactera pas.</p>
  <p style="margin:8px 0 10px;text-align:center"><a href="${esc(p.confirm_url)}" style="display:inline-block;background:#0a1628;color:#fff;font-weight:700;font-size:13px;padding:10px 20px;border-radius:8px;text-decoration:none">Je confirme ma demande de contact</a></p>
  <p ${st}>Une fois confirmée, S@FE conserve vos coordonnées et ce diagnostic pendant 3 ans après notre dernier échange, puis les supprime.
  <strong>Retirer votre consentement :</strong> répondez à cet e-mail ou écrivez à ${retrait} ; nous cessons alors tout contact et supprimons vos coordonnées sous 30 jours.</p>`
    : `<p ${st}><strong>Contact :</strong> vous n'avez pas demandé à être contacté.
  S@FE ne conserve pas vos coordonnées : ce rapport vous est seulement envoyé, sans copie à notre équipe et sans relance.</p>
  <p ${st}>Si vous changez d'avis, ou pour toute question sur vos données, écrivez à ${a(`mailto:${CONTACT}`, CONTACT)}.</p>`;
  return `${corps}
  <p style="margin:0;font-size:11px;color:#1e40af;line-height:1.5">Envoi assuré par nos sous-traitants techniques (Cloudflare, Brevo) ; données jamais revendues — ${a(POLITIQUE, "politique de confidentialité")}.</p>`;
}

function buildHtml(p) {
  const rows  = p.rows;            // déjà bornées et neutralisées (sanitizeRows)
  const recos = p.recommandations; // idem (sanitizeRecos)

  const rowsHtml = rows.map(r => {
    const bg    = r.is_ok ? "#d1fae5" : r.is_warn ? "#fef3c7" : "#fee2e2";
    const color = r.is_ok ? "#065f46" : r.is_warn ? "#92400e" : "#991b1b";
    return `<tr>
      <td style="padding:9px 10px;border-bottom:1px solid #f3f4f6;font-size:13px;width:55%">${esc(r.question)}</td>
      <td style="padding:9px 10px;border-bottom:1px solid #f3f4f6;font-size:13px">${esc(r.reponse)}</td>
      <td style="padding:9px 10px;border-bottom:1px solid #f3f4f6;white-space:nowrap">
        <span style="background:${bg};color:${color};padding:2px 9px;border-radius:99px;font-size:11px">${esc(r.text)}</span>
      </td></tr>`;
  }).join("");

  const recoHtml = recos.length
    ? recos.map(r => `<li style="margin-bottom:6px;padding-left:4px">${esc(r)}</li>`).join("")
    : "<li>Maintenir le niveau de conformité actuel — bon travail !</li>";

  const mColor = esc(p.mission_color || "#0a1628");
  const nBg    = esc(p.niveau_bg || "#f8fafc");
  const nBd    = esc(p.niveau_border || "#e2e8f0");
  const nColor = esc(p.niveau_color || "#0a1628");

  return `<!DOCTYPE html>
<html lang="fr" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Votre diagnostic ${esc(p.mission)} — S@FE</title>
<style>
body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
table,td{mso-table-lspace:0pt;mso-table-rspace:0pt}
img{border:0;outline:none;text-decoration:none}
body{margin:0;padding:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif}
@media only screen and (max-width:600px){
  .em-w{width:100%!important}.em-p{padding:24px 16px!important}
  .score-n{font-size:44px!important}.col-h{display:block!important;width:100%!important}
  .hide-m{display:none!important}.cta{display:block!important;text-align:center!important}
}
</style>
</head>
<body>
<table role="presentation" class="em-w" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f4f6">
<tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">

<!-- HEADER -->
<tr><td style="background:#0a1628;padding:22px 28px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
<td style="vertical-align:middle">
  <span style="font-size:22px;font-weight:900;color:#fff;letter-spacing:-1px">S<span style="color:#f59e0b">@</span>FE</span>
  <span style="display:block;font-size:10px;color:#94a3b8;letter-spacing:2px;text-transform:uppercase;margin-top:2px">Safe Digitalisation</span>
</td>
<td style="text-align:right;vertical-align:middle">
  <span style="font-size:15px;font-weight:700;color:${mColor}">Diagnostic ${esc(p.mission)}</span>
  <span style="display:block;font-size:11px;color:#94a3b8;margin-top:3px">${esc(p.date)}</span>
</td>
</tr></table>
</td></tr>

<!-- BODY -->
<tr><td class="em-p" style="padding:32px 28px">

<p style="margin:0 0 8px;font-size:17px;font-weight:700;color:#0a1628">Bonjour ${esc(p.nom)},</p>
<p style="margin:0 0 24px;font-size:14px;color:#4b5563;line-height:1.6">
  Voici les résultats de votre diagnostic <strong>${esc(p.mission)}</strong> réalisé par votre conseiller S@FE.
  Ce rapport confidentiel vous est adressé à titre personnel.
</p>

<!-- Score -->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
       style="background:${nBg};border:2px solid ${nBd};border-radius:12px;margin-bottom:24px">
<tr><td style="padding:24px 20px;text-align:center">
  <span class="score-n" style="display:block;font-size:52px;font-weight:900;color:${nColor};line-height:1">${esc(p.score)}%</span>
  <span style="display:block;font-size:13px;color:#6b7280;margin-top:6px">Score ${esc(p.mission)} — <strong style="color:${nColor}">${esc(p.niveau)}</strong></span>
</td></tr>
</table>

<!-- Coordonnées -->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
       style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:24px">
<tr><td style="padding:14px 16px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
<tr>
  <td class="col-h" width="50%" style="vertical-align:top;padding-bottom:8px">
    <span style="display:block;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:700">Nom</span>
    <span style="display:block;font-size:13px;color:#0f172a;margin-top:2px">${esc(p.nom)}</span>
  </td>
  <td class="col-h" width="50%" style="vertical-align:top;padding-bottom:8px">
    <span style="display:block;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:700">Entreprise</span>
    <span style="display:block;font-size:13px;color:#0f172a;margin-top:2px">${esc(p.entreprise)}</span>
  </td>
</tr>
<tr>
  <td class="col-h" width="50%" style="vertical-align:top">
    <span style="display:block;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:700">E-mail</span>
    <span style="display:block;font-size:13px;color:#0f172a;margin-top:2px">${esc(p.email)}</span>
  </td>
  <td class="col-h" width="50%" style="vertical-align:top">
    <span style="display:block;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:700">Téléphone</span>
    <span style="display:block;font-size:13px;color:#0f172a;margin-top:2px">${esc(p.telephone)}</span>
  </td>
</tr>
</table>
</td></tr>
</table>

<!-- Tableau résultats -->
<p style="margin:0 0 10px;font-size:14px;font-weight:700;color:#0a1628">Détail des réponses</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
       style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;margin-bottom:24px;font-size:13px">
<thead>
<tr style="background:${mColor}">
  <th style="padding:9px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;font-weight:700;width:55%">Question</th>
  <th class="hide-m" style="padding:9px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;font-weight:700">Réponse</th>
  <th style="padding:9px 12px;text-align:left;color:#fff;font-size:11px;text-transform:uppercase;font-weight:700">Statut</th>
</tr>
</thead>
<tbody>${rowsHtml}</tbody>
</table>

<!-- Recommandations -->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
       style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;margin-bottom:24px">
<tr><td style="padding:16px 18px">
  <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#166534">&#10003; Recommandations prioritaires</p>
  <ul style="margin:0;padding-left:18px;color:#166534;font-size:13px;line-height:1.7">${recoHtml}</ul>
</td></tr>
</table>

<!-- CTA -->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:28px">
<tr><td align="center">
  <a class="cta" href="${esc(p.rdv_url)}"
     style="display:inline-block;background:#f59e0b;color:#0a1628;font-weight:700;font-size:14px;padding:13px 28px;border-radius:8px;text-decoration:none">
    Prendre rendez-vous pour un accompagnement
  </a>
</td></tr>
</table>

<!-- Conseiller -->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
       style="background:#f8fafc;border-left:3px solid ${mColor};border-radius:0 8px 8px 0;margin-bottom:24px">
<tr><td style="padding:14px 16px">
  <p style="margin:0 0 2px;font-size:12px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:1px">Votre conseiller S@FE</p>
  <p style="margin:0;font-size:14px;color:#0f172a;font-weight:600">${esc(p.conseiller)}</p>
  <p style="margin:4px 0 0;font-size:13px;color:#4b5563">contact@safe-digitalisation.fr</p>
</td></tr>
</table>

<!-- RGPD : texte exact selon le choix du visiteur -->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
<tr><td style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:12px 14px">
  ${rgpdHtml(p)}
</td></tr>
</table>

</td></tr>

<!-- FOOTER -->
<tr><td style="background:#f8fafc;border-top:1px solid #e5e7eb;padding:18px 28px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
  <td><span style="font-size:11px;color:#9ca3af">S@FE · Safe Digitalisation<br>contact@safe-digitalisation.fr</span></td>
  <td style="text-align:right"><span style="font-size:11px;color:#9ca3af">Rapport généré le ${esc(p.date)}</span></td>
</tr></table>
<p style="margin:10px 0 0;font-size:10px;color:#d1d5db;text-align:center">
  Vous recevez cet e-mail car un diagnostic S@FE a été demandé avec cette adresse.
  Si vous n'êtes pas à l'origine de cette demande, répondez « STOP » : nous supprimerons ces coordonnées.
  Ce rapport est confidentiel et destiné uniquement à son destinataire.
</p>
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

const clean = (v, max) => String(v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);

// Texte libre : une ligne, caractères invisibles retirés, liens et noms de domaine
// neutralisés, longueur bornée. Empêche d'utiliser le formulaire pour faire envoyer
// un message publicitaire ou un lien à un tiers.
const neutral = (v, max) => clean(v, max * 4)
  .replace(/[\u0000-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "")
  .replace(/\b(?:https?|ftp):\/\/\S*/gi, "[lien retiré]")
  .replace(/\bwww\.\S*/gi, "[lien retiré]")
  .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?!(?:txt|xml|html?|json|pdf|js|css|md|csv|php)\b)[a-z]{2,24}\b(?:\/\S*)?/gi, "[lien retiré]")
  .replace(/\s{2,}/g, " ")
  .trim()
  .slice(0, max);

const sanitizeRows = (rows) => (Array.isArray(rows) ? rows : []).slice(0, 40)
  .filter(r => r && typeof r === "object")
  .map(r => ({
    question: neutral(r.question, 300),
    reponse: neutral(r.reponse, 160),
    text: neutral(r.text, 40),
    is_ok: r.is_ok === true,
    is_warn: r.is_ok !== true && r.is_warn === true,
  }))
  .filter(r => r.question);

const sanitizeRecos = (recos) => (Array.isArray(recos) ? recos : []).slice(0, 20)
  .map(r => neutral(r, 400))
  .filter(Boolean);

const parisDate = (d) => {
  const f = (o) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", ...o }).format(d);
  return `${f({ day: "2-digit", month: "2-digit", year: "numeric" })} à ${f({ hour: "2-digit", minute: "2-digit" })}`;
};

// ── Jetons de confirmation (double opt-in), sans stockage ─────────────────────
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (t) => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((t.length + 3) % 4)), (c) => c.charCodeAt(0));

async function optinKey(secret) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("safe-audits-optin:" + secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sealToken(secret, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await optinKey(secret),
    new TextEncoder().encode(JSON.stringify(data))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return b64u(out);
}

async function openToken(secret, token) {
  if (typeof token !== "string" || token.length > 3000 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    const bin = unb64u(token);
    if (bin.length < 29) return null;
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bin.slice(0, 12) }, await optinKey(secret), bin.slice(12));
    return JSON.parse(new TextDecoder().decode(pt));
  } catch { return null; }
}

async function brevo(env, payload) {
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) console.error("Brevo", r.status, (await r.text()).slice(0, 300));
  return r.ok;
}

async function limited(binding, key) {
  if (!binding) return false; // binding absent (dev local) : pas de limite
  const { success } = await binding.limit({ key });
  return !success;
}

async function turnstileOk(token, secret, ip) {
  if (!secret || typeof token !== "string" || !token) return false;
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip && ip !== "unknown") form.append("remoteip", ip);
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    return (await r.json()).success === true;
  } catch { return false; }
}

async function sendAudit(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const origin = request.headers.get("Origin");
  if (origin && !ALLOWED_ORIGINS.has(origin) && !/^http:\/\/localhost(:\d+)?$/.test(origin)) {
    return json({ error: "forbidden" }, 403);
  }
  if (!env.BREVO || !env.TURNSTILE_SECRET || !env.OPTIN_SECRET) return json({ error: "service_unavailable" }, 500);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ error: "payload_too_large" }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }

  const email = clean(body.to_email, 254).toLowerCase();
  const nom = neutral(body.to_name, 80);
  const p = body.params;
  // Consentement à être contacté (RGPD 6.1.a) : booléen strict, jamais supposé.
  // Toute autre valeur ("true", 1, absent…) vaut NON.
  const consent = body.consent_contact === true;
  if (!nom || !EMAIL_RE.test(email) || !p || typeof p !== "object") return json({ error: "invalid_params" }, 400);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await limited(env.RL_IP, ip) || await limited(env.RL_EMAIL, email)) return json({ error: "rate_limit" }, 429);

  if (!(await turnstileOk(body.turnstile_token, env.TURNSTILE_SECRET, ip))) return json({ error: "captcha_invalide" }, 403);

  // Liste blanche de champs : rien du client n'est recopié tel quel.
  const now = new Date();
  const mission = MISSIONS[p.mission_id] || "S@FE";
  const scoreN = Math.min(100, Math.max(0, parseInt(p.score, 10) || 0));
  const dateClient = typeof body.consent_date === "string" && !isNaN(Date.parse(body.consent_date))
    ? new Date(body.consent_date).toISOString() : "";
  const params = {
    nom,
    email,
    entreprise: neutral(p.entreprise, 120) || "—",
    telephone: clean(p.telephone, 40).replace(/[^0-9+().\s-]/g, "").slice(0, 25).trim() || "—",
    mission,
    mission_color: color(p.mission_color, "#0a1628"),
    niveau: neutral(p.niveau, 40),
    niveau_color: color(p.niveau_color, "#0a1628"),
    niveau_bg: color(p.niveau_bg, "#f8fafc"),
    niveau_border: color(p.niveau_border, "#e2e8f0"),
    score: String(scoreN),
    date: parisDate(now).split(" à ")[0],
    rows: sanitizeRows(p.rows),
    recommandations: sanitizeRecos(p.recommandations),
    conseiller: "Safe Digitalisation",
    rdv_url: `mailto:${CONTACT}?subject=` + encodeURIComponent("Accompagnement suite à mon diagnostic " + mission),
    consent,
    consent_le: consent ? parisDate(now) : "",
    confirm_url: "",
  };

  // Case cochée : lien de confirmation chiffré (rien n'est stocké, rien n'est envoyé à contact@).
  if (consent) {
    const token = await sealToken(env.OPTIN_SECRET, {
      v: 1, e: email, n: nom, tel: params.telephone, ent: params.entreprise,
      m: mission, s: params.score, niv: params.niveau,
      ck: now.toISOString(), dc: dateClient, exp: now.getTime() + OPTIN_DAYS * 86400000,
    });
    params.confirm_url = `${CONFIRM_PAGE}#t=${token}`;
  }

  const sujet = mission;
  const ok = await brevo(env, {
    to: [{ email, name: nom }], // destinataire unique : l'adresse saisie
    subject: `Votre diagnostic ${sujet} — résultats & recommandations`,
    htmlContent: buildHtml(params),
    sender: SENDER,
    replyTo: SENDER,
  });
  if (!ok) return json({ error: "mail_failed" }, 502);

  // Aucune notification interne ici : avec la case cochée, elle ne part qu'après
  // confirmation par le titulaire de l'adresse (/api/confirm-contact).
  return json({ ok: true, confirmation: consent });
}

async function confirmContact(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const origin = request.headers.get("Origin");
  if (origin && !ALLOWED_ORIGINS.has(origin) && !/^http:\/\/localhost(:\d+)?$/.test(origin)) {
    return json({ error: "forbidden" }, 403);
  }
  if (!env.BREVO || !env.OPTIN_SECRET) return json({ error: "service_unavailable" }, 500);

  const raw = await request.text();
  if (raw.length > 4096) return json({ error: "payload_too_large" }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (await limited(env.RL_IP, ip)) return json({ error: "rate_limit" }, 429);

  const d = await openToken(env.OPTIN_SECRET, body && body.t);
  if (!d || d.v !== 1 || !EMAIL_RE.test(String(d.e || ""))) return json({ error: "lien_invalide" }, 400);
  if (typeof d.exp !== "number" || Date.now() > d.exp) return json({ error: "lien_expire" }, 410);
  // Limite les doublons (double clic, lien rouvert) : 2 confirmations par minute et par adresse.
  if (await limited(env.RL_EMAIL, "confirm:" + d.e)) return json({ error: "rate_limit" }, 429);

  const now = new Date();
  const ck = new Date(d.ck);
  const notif = `<p><strong>Nouveau diagnostic ${esc(d.m)}</strong> — score ${esc(d.s)}% (${esc(d.niv)})</p>
<ul><li>Nom : ${esc(d.n)}</li><li>E-mail : ${esc(d.e)}</li><li>Téléphone : ${esc(d.tel)}</li><li>Entreprise : ${esc(d.ent)}</li></ul>
<p><strong>Consentement à être contacté : oui, le ${esc(parisDate(now))}</strong> (heure de Paris).
Case (non pré-cochée) cochée le ${esc(isNaN(ck) ? "?" : parisDate(ck))}${d.dc ? ` (navigateur : ${esc(d.dc)})` : ""}, puis confirmée par le titulaire de l'adresse via le lien personnel envoyé à ${esc(d.e)} (double opt-in).</p>
<p>Conservation : 3 ans après le dernier contact. Retrait : si la personne le demande (réponse à ${CONTACT}), cesser tout contact et supprimer ce message et ses coordonnées sous 30 jours.</p>
<p>Le rapport complet a été envoyé au visiteur ; répondre à ce message écrit directement à ${esc(d.n)}.</p>`;
  const ok = await brevo(env, {
    to: [{ email: env.NOTIFY_EMAIL || DEFAULT_NOTIFY }],
    subject: `[Audit ${clean(d.m, 60)}] ${clean(d.n, 80)} — ${clean(d.s, 3)}% — contact confirmé`,
    htmlContent: notif,
    sender: SENDER,
    replyTo: { email: d.e, name: clean(d.n, 80) },
  });
  if (!ok) return json({ error: "mail_failed" }, 502);
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/send-audit") return sendAudit(request, env);
    if (pathname === "/api/confirm-contact") return confirmContact(request, env);
    return env.ASSETS.fetch(request);
  },
};
