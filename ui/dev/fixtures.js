/* Dev-only fixtures for the UI. app.js loads this file with a dynamic import() only when the page URL
   carries ?data=worst|empty|one|huge|vast|extreme. Without the parameter nothing here is fetched or run.

   Every GET the UI makes is answered from here; every write is logged in globalThis.__calls ({method, path, body})
   and refused, except three that a test needs to see answered: PATCH /api/recordings/{rid} (kept in memory for this
   page only), POST /api/ask and POST /api/recordings/{rid}/cancel. Nothing is ever sent, so a fixture page can never
   write to the real engine. The worst case is realistic, not random: Spanish titles of the length a model writes, a
   4-hour meeting, a URL and a branch name that cannot wrap, one Japanese title, three voices, thirty action items,
   a failed recording with a long engine error, a running job at chunk 38 of 60. "demo" is the opposite: one ordinary week of realistic
   meetings, for the README's animated demo. */

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const NOW = Date.now();
const STATES = { worst: 200, empty: 0, one: 1, huge: 2000, extreme: 40, vast: 20000 };
/* "vast" is "huge" ten times over, with a running and a queued job among its rows: the library list passes its 5,000-row line and is virtualised. */
const BIG = (s) => s === "huge" || s === "vast";
/* "extreme" is "worst" with the values a real library eventually holds: a file name for a title, Arabic, Thai and emoji names, voices named
   with the longest name the field takes, an item with no pipeline, a 14-hour recording, a 900-chunk job, 60 search hits, 80 open items. */
const W = (s) => s === "worst" || s === "extreme";

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pad = (n) => String(n).padStart(2, "0");
const clock = (s) => `${pad(Math.floor(s / 60))}:${pad(Math.floor(s) % 60)}`;

const URL_TOKEN = "https://intranet.example.com/proyectos/migracion-erp/fase-2/documentos/acta-2026-11-12-v3-final-revisada.pdf";
const BRANCH = "feature/AH-4821-migracion-facturacion-electronica-dian-resolucion-000165";

const TITLES = [
  "Revisión trimestral de arquitectura de plataforma y plan de migración de los servicios heredados al nuevo clúster de producción",
  "Sincronización semanal de producto, diseño e ingeniería: priorización del backlog de la versión 3.4 y acuerdos con el equipo comercial",
  "Retrospectiva del incidente de facturación electrónica del 12 de noviembre: causa raíz, línea de tiempo y acciones correctivas",
  "Kickoff del proyecto «Ñandú»: alcance, responsabilidades y calendario de entregables con la consultora externa",
  "Entrevista técnica: ingeniera de datos sénior (candidata 07), ronda de arquitectura y modelado dimensional",
  "Daily",
  "Reunión con Fernández-Villaseñor & Asociados sobre contrato marco, renovación de licencias y soporte 24x7",
  "Planificación de capacidad 2027: presupuesto de infraestructura, reservas anuales y estrategia de costes en la nube",
  "会議: 製品ロードマップとリリース計画のレビュー (2027年第1四半期)",
  `Revisión del PR ${BRANCH}`,
  "1:1",
  "Demo",
  "Formación interna: introducción a la observabilidad con trazas distribuidas",
  "Comité de seguridad: hallazgos de la auditoría externa y plan de remediación por prioridad",
];

/* Writes a page attempted, and what the page changed in memory (a rename, done marks, names for voices). */
globalThis.__calls = globalThis.__calls || [];
const overlay = {};            // rid -> { name?, actionsDone?, speakers? }
const cancelled = new Set();   // rids whose job the page cancelled

const SENTENCES = [
  "Buenos días a todos, empezamos con el repaso de los puntos pendientes de la semana pasada y después pasamos a la planificación.",
  "Yo creo que deberíamos mover la fecha de entrega al jueves, porque el equipo de QA todavía no ha terminado la regresión completa.",
  "Perfecto, entonces queda acordado: Fernanda actualiza el documento de requisitos y lo comparte antes del mediodía.",
  "El coste mensual de la infraestructura subió un dieciocho por ciento, sobre todo por el almacenamiento de los registros de auditoría.",
  "No me queda claro quién es el responsable de la integración con el proveedor de pagos, ¿lo vemos al final de la reunión?",
  "We should double check the rollout plan with the platform team before we announce the date to the customer.",
  `El documento está en ${URL_TOKEN} para quien lo necesite.`,
  `La rama es ${BRANCH} y la revisión está abierta desde ayer por la tarde.`,
  "Sí.",
  "Vale, adelante.",
  "Entiendo la preocupación, pero si repartimos el trabajo de migración en tres oleadas podemos mantener el servicio estable durante el cambio, validar cada oleada con el cliente piloto y revertir sin perder datos si algo sale mal; además, el equipo de soporte ya tiene preparado el guion para comunicar las ventanas de mantenimiento a los usuarios afectados.",
  "Necesitamos una estimación realista antes del viernes, aunque sea con un margen amplio.",
  "来週の月曜日までに、製品ロードマップの最終版を共有します。よろしくお願いします。",
];

const ACTION_TEXTS = [
  "Actualizar el documento de requisitos con los cambios acordados y compartirlo con el equipo antes del mediodía",
  `Revisar la rama ${BRANCH} y dejar comentarios en el PR`,
  `Subir el acta firmada a ${URL_TOKEN}`,
  "Confirmar con el proveedor de pagos la fecha de la ventana de mantenimiento y avisar a soporte",
  "Preparar una estimación de costes de la migración por oleadas, con tres escenarios y sus riesgos, para la reunión del comité de dirección del próximo martes",
  "Enviar el resumen",
  "Agendar la sesión de seguimiento con el cliente piloto",
  "Revisar los registros de auditoría de octubre",
];

const DECISIONS = [
  "Se mueve la fecha de entrega de la versión 3.4 al jueves 19 de noviembre para completar la regresión.",
  "La migración se hará en tres oleadas, empezando por el cliente piloto.",
  "Se aprueba el presupuesto de infraestructura 2027 con una reserva anual del sesenta por ciento.",
  "Se descarta la integración directa con el proveedor antiguo.",
  "El equipo de soporte comunica las ventanas de mantenimiento con cinco días hábiles de antelación y publica el calendario completo en la intranet junto con el procedimiento de reversión aprobado por el comité de cambios.",
  "Se pospone la decisión sobre la renovación de licencias hasta recibir la oferta definitiva.",
];

/* ---------- ?data=extreme: what a library holds after a year of use ---------- */

/* Titles by list position (newest first). Each is a value a user, a phone or an import produces: a file name kept as the title, Arabic,
   an emoji first, one letter, Thai with no spaces, stacked Vietnamese marks, markup typed as text, an emoji alone. */
const EXTREME_TITLES = [
  "IMG_20261112_093022_HDR_acta_reunion_comite_direccion_revisada_por_legal_y_aprobada_FINAL_v12_corregida.m4a",
  "اجتماع مراجعة الهندسة المعمارية الفصلية وخطة نقل الخدمات القديمة إلى المجموعة الجديدة",
  "👩🏽‍💻 Priya: sesión de onboarding del equipo de datos",
  "J",
  "ประชุมทบทวนสถาปัตยกรรมแพลตฟอร์มประจำไตรมาสและแผนการย้ายระบบเดิม",
  "Đặng Thị Ngọc Hân: họp rà soát kiến trúc nền tảng hằng quý",
  "Reunión sin datos",
  "<script>alert(1)</script> & **negrita** &amp; <b>no es negrita</b>",
  "🎙️",
];
const XL_NAME_LONG = "Konstantin Oberhauser-Wettstein de la Fuente-Villalobos";   // 55 characters: the name field takes 60
const XL_NAME_MAIL = "bartholomew.fitzgerald@northwind-industries.example.com";
const XL_SPEAKERS = { "0": XL_NAME_LONG, "2": XL_NAME_MAIL, "3": "🦊 Zorro" };
const XL_TOKEN = "Q3_Board_Deck_FINAL_revised_v12_approved_by_legal_and_finance_and_the_audit_committee_2026-11-12_signed.pdf";
const XL_SENTENCES = [
  "تقرر نقل الخدمات القديمة إلى المجموعة الجديدة على ثلاث موجات مع التحقق من كل موجة مع العميل التجريبي قبل الإعلان عن الموعد.",
  "ตกลงกันว่าจะย้ายบริการเดิมไปยังคลัสเตอร์ใหม่เป็นสามระลอก และตรวจสอบแต่ละระลอกกับลูกค้านำร่องก่อนประกาศวันที่",
  "El documento es " + XL_TOKEN + " y la versión anterior sigue en la carpeta compartida del comité.",
  "Marcado como texto: <b>no negrita</b>, <script>window.x=1</script>, &amp; y **dos asteriscos** tal cual.",
  "🦊 Entendido, 🚀 adelante con la migración 🎉",
  "Les voy a contar cómo llegamos hasta aquí. " + "Primero revisamos el estado de la migración de los servicios heredados al nuevo clúster, después el impacto en la facturación electrónica y en los informes mensuales, luego el calendario de las tres oleadas y los riesgos de cada una, y al final los acuerdos con el proveedor de pagos y con el equipo de soporte para comunicar las ventanas de mantenimiento a los usuarios afectados. ".repeat(4),
];
const XL_ACTIONS = [
  "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
  XL_TOKEN,
  "Confirmar con el proveedor de pagos la ventana de mantenimiento, avisar a soporte, actualizar el calendario de la intranet, enviar el comunicado a los clientes afectados y dejar el procedimiento de reversión aprobado por el comité de cambios en la carpeta compartida antes de la reunión del jueves con dirección y finanzas. ".repeat(2),
  "🦊🚀🎉",
  "مراجعة خطة النقل مع الفريق",
  "<b>no es negrita</b> &amp; **dos asteriscos**",
];
const XL_DECISIONS = [
  "El presupuesto 2027 se aprueba con la reserva anual del sesenta por ciento, la contingencia del ocho por ciento para la nube y el recorte de licencias que nadie usa, y se revisa en el comité de marzo con los datos reales del primer trimestre. ".repeat(2),
  XL_TOKEN,
];

const LONG_ERROR ="ASR failed: CUDA out of memory. Tried to allocate 2.35 GiB (GPU 0; 12.00 GiB total capacity; 9.81 GiB already allocated; 0 bytes free; 10.02 GiB reserved in total by PyTorch) while decoding /home/usuario/Afterhear/recordings/20261112-093000/mic.webm";

const LONG_SUMMARY = `**Contexto.** La reunión repasó el estado de la migración de los servicios heredados al nuevo clúster y el impacto en la facturación electrónica. Participaron producto, ingeniería, soporte y el proveedor de pagos.

- La regresión completa no terminó, por lo que la entrega de la versión 3.4 pasa al jueves.
- El coste mensual de infraestructura subió un **18 %** por el almacenamiento de registros de auditoría.
- Documento de referencia: ${URL_TOKEN}
- Rama en revisión: \`${BRANCH}\`

**Siguientes pasos.** Repartir la migración en tres oleadas, validar cada una con el cliente piloto y comunicar las ventanas de mantenimiento con cinco días hábiles de antelación.`;

/* ---------- ?data=demo: one ordinary week, for the README's animated demo ---------- */

/* Not a stress case. Seven processed meetings over the last six days, English except one Spanish meeting, short titles, 15-55 minutes,
   two to four transcript lines to the minute. Every person, company and device here is fictional. A meeting's start is a wall-clock
   time the engine stored as UTC, and its id is that stamp: fixed, so a link or a citation stays true across page loads. The day is
   chosen by place (today, yesterday, ...), and never later than the local time the page opened at. */
const demoAt = (d, clockText) => {
  const [h, m] = clockText.split(":").map(Number), t = new Date(NOW);
  t.setDate(t.getDate() - d);
  t.setHours(h, m, 0, 0);
  const tz = new Date(t).getTimezoneOffset() * MIN;   // the offset on that day, not today's
  if (t.getTime() + tz > NOW) t.setDate(t.getDate() - 1);   // a meeting cannot start in the future
  return t.getTime() + tz;
};
const demoId = (t) => new Date(t).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
const demoDue = (d) => { const t = new Date(NOW); t.setDate(t.getDate() - d); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };

/* day back, start, minutes, title, summary, decisions, actions [task, owner first name or "" for me, due day back or null, done] */
const DEMO = [
  { day: 0, at: "09:00", min: 15, title: "1:1 with Priya",
    summary: "Short one-to-one on the incident follow-up and on the new hire starting next month. Priya keeps the postmortem and we agreed to pair on the rotation handover.",
    decisions: ["Priya keeps the postmortem and brings its draft to the next 1:1."],
    actions: [["Send Priya the draft rotation handover", "Sam", 3, false], ["Share the postmortem draft with the team", "Priya", 2, true]] },
  { day: 1, at: "15:00", min: 45, title: "Q1 roadmap review",
    summary: "The team walked the Q1 roadmap and sized the three bets. The release freeze starts Monday 15 December, and the billing rework stays out of scope until Q2.",
    decisions: ["The release freeze starts Monday 15 December and lasts two weeks.", "The billing rework moves to Q2 so the freeze has nothing half done in it.", "Two engineers stay on the checkout path until the incident actions close."],
    actions: [["Publish the release freeze dates in the team calendar", "Lena", 1, false], ["Move the billing rework to the Q2 board", "Jonas", 2, false], ["Draft the rollback runbook for the checkout path", "Marco", 2, true]] },
  { day: 2, at: "10:15", min: 42, title: "Incident review: checkout latency",
    summary: "The review covered the 38 minutes of slow checkout on Sunday night. A connection pool shared with the pricing service ran out, and the rollback to the previous build brought latency back to normal.",
    decisions: ["Cap the pool at 60 connections and give checkout its own pool.", "Every deploy on the checkout path needs a rollback step in the runbook."],
    actions: [["Split the checkout connection pool from the pricing one", "Marco", 4, false], ["Add the rollback step to the deploy checklist", "Priya", 3, false], ["Post the latency chart in the incident channel", "Sam", 2, true]] },
  { day: 3, at: "09:30", min: 35, title: "Weekly product sync",
    summary: "Product and engineering went through the week's open items. Onboarding is close enough to demo, and the storage pricing question goes back to the vendor before anyone commits.",
    decisions: ["The onboarding redesign demos to the wider team on Thursday."],
    actions: [["Book the onboarding demo room for Thursday", "Lena", 1, true], ["Ask the vendor for written storage pricing", "Jonas", 3, false]] },
  { day: 3, at: "14:00", min: 20, title: "Revisión semanal con soporte",
    summary: "Soporte y producto repasaron los tickets de la semana. Los tres casos de facturación se resolvieron y acordamos una llamada de quince minutos cada lunes.",
    decisions: ["Soporte y producto tendrán una llamada de quince minutos cada lunes."],
    actions: [["Reenviar los tickets cerrados al equipo de producto", "Lena", 4, false], ["Preparar el resumen mensual de incidencias", "Marco", 6, false]] },
  { day: 4, at: "16:30", min: 55, title: "Design crit: onboarding",
    summary: "Design crit on the first three onboarding steps. The skip link moves above the fold and the team dropped the tutorial video from the first run.",
    decisions: ["The skip link moves above the fold on every step.", "No tutorial video in the first run."],
    actions: [["Update the onboarding file with the crit notes", "Lena", 2, true], ["Write the copy for step three", "Priya", 5, false]] },
  { day: 5, at: "13:00", min: 30, title: "Vendor call: storage pricing",
    summary: "The storage vendor presented its new tiers. Egress is cheaper than last quarter but the minimum commitment is higher, so a written quote comes before any decision.",
    decisions: ["Ask for a written quote before deciding on the higher tier."],
    actions: [["Compare the new tiers with our current storage bill", "Jonas", 2, false], ["Send the vendor our usage figures", "Sam", 1, true]] },
];

/* [start s, speaker, line]. Speaker "1" is the mic (the owner); "0" and "2" are the two voices on the system audio. */
const DEMO_LINES = {
  "1:1 with Priya": [
    [0, "1", "Morning. How did the incident follow-up land?"], [18, "0", "Mostly fine. Two action items are still open."], [39, "1", "Which ones?"],
    [52, "0", "The pool split and the checklist change."], [74, "1", "Right. Keep the postmortem yourself, you saw it closest."], [95, "0", "Happy to."],
    [110, "1", "And the new hire starts next month?"], [128, "0", "Monday the eighth."], [145, "1", "Then I will send you the draft rotation handover."], [168, "0", "That helps."],
    [186, "1", "Anything else before we close?"], [200, "0", "The draft postmortem. I will share it by Wednesday."], [228, "1", "Good. Let us keep next week short too."],
  ],
  "Q1 roadmap review": [
    [0, "1", "Let us start with the three bets for Q1."], [22, "0", "Checkout, onboarding and the storage migration."], [47, "2", "Onboarding already has design work."],
    [68, "1", "Good. Priya, what is left there?"], [90, "0", "Two steps, then a demo."], [108, "2", "The release freeze is the real constraint."], [130, "1", "When does it start?"],
    [148, "2", "Monday 15 December, two weeks."], [171, "1", "Then billing moves to Q2."], [194, "0", "That keeps the freeze clean."], [215, "1", "Agreed. Billing is out of scope."],
    [240, "2", "Two engineers stay on checkout until the actions close."], [262, "0", "Lena will put the dates in the calendar."], [290, "1", "Jonas moves billing and I want a rollback runbook."],
    [320, "2", "Marco is writing that one."], [350, "1", "Then we are done. Thanks everyone."],
  ],
  "Incident review: checkout latency": [
    [0, "1", "Sunday night, 38 minutes of slow checkout. What happened?"], [26, "0", "The connection pool ran out."], [48, "2", "Checkout and pricing share that pool."],
    [72, "1", "Why did pricing spike?"], [94, "0", "A vendor backfill went through it."], [116, "2", "We rolled back to the previous build."], [138, "1", "That brought it back?"],
    [156, "0", "Within four minutes."], [175, "1", "So the client is fine."], [196, "2", "Yes. No data loss."], [214, "1", "That was the right call."],
    [236, "0", "The runbook has no rollback step for checkout."], [262, "1", "Then add one."], [280, "2", "I will cap the pool at 60 and split it."],
    [306, "0", "Splitting it is the real fix."], [330, "1", "Agreed. Priya writes the checklist, Marco splits the pool."], [365, "2", "Both by Friday."],
  ],
  "Weekly product sync": [
    [0, "1", "Quick round, ten minutes each."], [20, "0", "Onboarding is near enough to demo."], [41, "1", "Thursday, wider team?"], [58, "0", "Thursday works."],
    [76, "1", "Then Lena books the room."], [98, "2", "Storage pricing is still open."], [120, "1", "What did the vendor say?"], [140, "2", "Only verbal numbers."],
    [160, "1", "Then nobody commits before it is in writing."], [186, "2", "Jonas will ask for it."], [206, "0", "Nothing else from product."], [228, "1", "Good, short week."],
  ],
  "Revisión semanal con soporte": [
    [0, "1", "Empecemos con los tickets de la semana."], [20, "0", "Fueron veintitrés, tres de facturación."], [44, "1", "¿Esos tres se cerraron?"],
    [64, "0", "Sí, los tres están resueltos."], [86, "2", "El pago duplicado era el más pesado."], [108, "1", "¿Se devolvió el cobro?"], [128, "0", "Sí, el mismo día."],
    [150, "1", "Bien. Lo demás, ¿algo que bloquea?"], [176, "2", "Nada de producto esta semana."], [198, "1", "Entonces propongo una llamada de quince minutos cada lunes."],
    [230, "0", "Me parece bien."], [248, "1", "Lena reenvía los tickets cerrados y Marco prepara el resumen mensual."], [282, "2", "Sin problema."], [300, "1", "Gracias a todos."],
  ],
  "Design crit: onboarding": [
    [0, "1", "Three steps today. Who wants to start?"], [22, "2", "The skip link is too low."], [40, "1", "Agreed, move it above the fold."], [62, "0", "Every step or just the first?"],
    [84, "1", "Every step."], [102, "2", "And the tutorial video?"], [120, "1", "Cut it. Nobody finishes it."], [140, "0", "Then step three gets new copy."], [164, "1", "Priya writes it."],
    [186, "2", "The illustrations stay?"], [204, "1", "They stay. Lena updates the file."], [228, "0", "With the crit notes?"], [248, "1", "Yes."], [270, "2", "Then we are set."],
    [290, "1", "Thanks, good session."], [310, "0", "Pricing still needs a written quote?"], [332, "1", "That is a separate call."],
  ],
  "Vendor call: storage pricing": [
    [0, "1", "Thanks for making time."], [18, "0", "Of course. We have new tiers since last quarter."], [44, "1", "Start with egress."], [62, "0", "It is cheaper by about a fifth."],
    [86, "1", "And storage?"], [104, "2", "Hot storage is flat, cold storage is cheaper."], [128, "1", "What about the commitment?"], [148, "0", "The minimum is higher on the new tier."],
    [172, "1", "How much?"], [190, "0", "Twelve months of the current volume."], [214, "2", "That is a lot for us."], [234, "1", "We decide on a written quote, not on this call."],
    [262, "0", "I will send it tomorrow."], [284, "1", "Good. Sam sends our usage figures today."], [310, "2", "Then we compare on Monday."], [330, "1", "Thanks."],
  ],
};

const DEMO_META = {
  recorder: { mic_device: "USB Microphone", screen_device: "Headphones [Loopback]", dead_tracks: [] },
  pipeline: { steps_done: ["asr", "merge", "postprocess", "index"], asr: { backend: "qwen3-asr", model: "Qwen/Qwen3-ASR-1.7B", rtf: 0.037 }, timings_s: { asr: 66.6, postprocess: 486.0, index: 1.2 } },
};
const DEMO_SPANISH = "Revisión semanal con soporte";
const demoSpeakers = (title) => (title === DEMO_SPANISH ? { "0": "Soporte", "2": "Producto" } : { "0": "Priya", "2": "Marco" });

/* Filled by the demo block further down, after the helpers it uses (publicItem, esc, clock) exist: a const declared here would sit in
   its temporal dead zone while the functions below it run at load time. */
let demoIdsFn = () => [];

/* The corrected transcript's HTML, in the engine's shape: a stamped paragraph every three lines, then the decisions, then the actions
   with their owners (a summary item only says whether it is the owner's own, so the page reads the name from here). */
function demoMd(m, segs) {
  const paras = [];
  for (let k = 0; k < segs.length; k += 3) {
    const g = segs.slice(k, k + 3);
    paras.push(`<p><strong><a class="ts" data-t="${Math.round(g[0].start_ms / 1000)}" href="#t=${Math.round(g[0].start_ms / 1000)}">[${clock(g[0].start_ms / 1000)}]</a></strong> — ${g.map((s) => esc(s.text)).join(" ")}</p>`);
  }
  const dec = `<p><strong>Decisions:</strong></p><ul>${m.decisions.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>`;
  const act = `<p><strong>Action items:</strong></p><ul>${m.actions.map(([text, owner, due, done]) => `<li>${done ? "[x]" : "[ ]"} <strong>${esc(owner || "Me")}</strong>: ${esc(text)}${due != null ? ` (due ${esc(demoDue(due))})` : ""}</li>`).join("")}</ul>`;
  return `${paras.join("")}<hr><h2>What was asked and decided</h2>${dec}${act}<hr><h2>Notes</h2><table><thead><tr><th>Heard</th><th>Corrected</th><th>Why</th></tr></thead><tbody><tr><td>after hear</td><td><strong>Afterhear</strong></td><td>Product name</td></tr></tbody></table>`;
}

function demoDetail(id) {
  const it = demoList().find((r) => r.id === id), i = demoIdsFn().indexOf(id);
  if (!it || i < 0) throw Object.assign(new Error("recording not found"), { status: 404 });
  const m = DEMO[i], raw = DEMO_LINES[m.title] || [];
  // The lines are an excerpt of the meeting: the last one ends like the others, not at the meeting's end, so talk time stays honest.
  const segs = raw.map(([s, speaker, text], k) => ({ start_ms: s * 1000, end_ms: (raw[k + 1] ? raw[k + 1][0] : s + 20) * 1000 - 400, text, speaker,
    source: "", lang: m.title === DEMO_SPANISH ? "es" : "en", flags: [] }));
  return { ...publicItem(it), speakers: demoSpeakers(m.title), meta: DEMO_META,
    summary: { summary: m.summary, sentenceSummary: m.summary,
      decisions: m.decisions.map((text) => ({ text, time_ms: null })),
      actionItems: m.actions.map(([text, owner, , done]) => ({ text: owner ? owner + ": " + text : text, time_ms: null, isMe: !owner, done })) },
    segments: segs, md: "transcript.corrected.md", hasAudio: true, _html: demoMd(m, segs) };
}

/* A demo search returns the passages a person would point at, by word: the meeting, the second the transcript says it, and the line. */
const DEMO_SEARCH = {
  rollback: [["Incident review: checkout latency", 138, "the rollback to the previous build brought latency back to normal."],
    ["Q1 roadmap review", 320, "Marco is writing the rollback runbook for the checkout path."],
    ["Incident review: checkout latency", 236, "The runbook has no rollback step for checkout."]],
  pricing: [["Vendor call: storage pricing", 104, "Hot storage is flat, cold storage is cheaper, and the minimum commitment is higher."],
    ["Vendor call: storage pricing", 234, "We decide on a written quote, not on this call."],
    ["Weekly product sync", 98, "Storage pricing is still open and the vendor has only verbal numbers."]],
  freeze: [["Q1 roadmap review", 148, "The release freeze starts Monday 15 December and lasts two weeks."],
    ["Q1 roadmap review", 194, "Billing moves to Q2 so the freeze has nothing half done in it."]],
};

const demoSearch = (q) => {
  const key = Object.keys(DEMO_SEARCH).find((k) => q.toLowerCase().includes(k));
  const hits = (DEMO_SEARCH[key] || []).map(([title, t, text], i) => {
    const r = demoList().find((x) => x.name === title);
    return { recording_id: r.id, name: r.name, started: r.started, start_ms: t * 1000, end_ms: t * 1000 + 16000, score: 1 - i / 10, text };
  });
  return { hits, warning: null };
};

/* POST /api/ask in the engine's shape: an answer with [n] markers, and the n sources behind them. */
const DEMO_ASK = {
  "When is the release freeze?": {
    answer: "The release freeze starts Monday 15 December and lasts two weeks [1]. Billing moved to Q2 so nothing ships half done during it [1]. Every deploy on the checkout path now needs a rollback step [2].",
    cites: [[1, "Q1 roadmap review", 148, "The release freeze starts Monday 15 December and lasts two weeks."],
      [2, "Incident review: checkout latency", 236, "The runbook has no rollback step for checkout, so every checkout deploy needs one."]],
  },
  "What did we decide about storage pricing?": {
    answer: "Nothing is settled on storage yet, because the vendor only gave verbal numbers [1]. The team agreed to decide on a written quote, and Jonas compares the new tiers with the current bill when it arrives [1]. Our usage figures went out the same day [2].",
    cites: [[1, "Vendor call: storage pricing", 234, "We decide on a written quote, not on this call."],
      [2, "Vendor call: storage pricing", 284, "Sam sends our usage figures today, then we compare on Monday."]],
  },
};

const demoAsk = (question) => {
  const q = String(question || "").trim(), key = Object.keys(DEMO_ASK).find((k) => k.toLowerCase() === q.toLowerCase())
    || (DEMO_ASK[q] ? q : /storage|pricing|vendor/i.test(q) ? "What did we decide about storage pricing?" : "When is the release freeze?");
  const a = DEMO_ASK[key], list = demoList();
  return { answer: a.answer, citations: a.cites.map(([n, title, t, text]) => {
    const r = list.find((x) => x.name === title);
    return { n, recording_id: r.id, name: r.name, start_ms: t * 1000, end_ms: t * 1000 + 16000, text };
  }) };
};

/* The open action items across the week, in the shape of GET /api/actions?open=1, newest meeting first. */
function demoActions() {
  const out = [];
  for (const r of demoList()) {
    const m = demoOf(r.id);
    m.actions.forEach(([text, owner, due, done], index) => {
      if (!done) out.push({ rid: r.id, meeting: r.name, started: r.started, index, text: owner ? `${owner}: ${text}` : text, done: false, isMe: !owner,
        ...(due != null ? { due: demoDue(due) } : {}) });
    });
  }
  return out;
}

/* ---------- the list ---------- */

const cache = {};

/* Built on first use, after the helpers above (publicItem, deps array) exist. Two meetings can share a day, so the id carries the
   position as the engine does ("yyyy-mm-dd-HHMM-n"): the stamps never collide when a meeting is moved a day back. */
demoIdsFn = () => DEMO.map((m, i) => demoId(demoAt(m.day, m.at)) + (i ? `-${i}` : ""));

function demoList() {
  if (cache.demo) return cache.demo;
  const ids = demoIdsFn();
  return (cache.demo = DEMO.map((m, i) => {
    const started = demoAt(m.day, m.at);
    return { id: ids[i], name: m.title, started: new Date(started - (started % 1000)).toISOString(), duration: m.min * MIN, kind: "done", processed: true,
      sentenceSummary: m.summary, hasMic: true, hasScreen: true, deadTracks: [], pipeline: { stage: "done", progress: 1, error: null, chunksDone: null, chunksTotal: null },
      coverage: { segments: 60, uncovered: 0, hallucinations: 0 } };
  }).sort((a, b) => b.started.localeCompare(a.started)));
}

const demoOf = (id) => { const i = demoIdsFn().indexOf(id); return i < 0 ? undefined : DEMO[i]; };

function kindOf(state, i) {
  if (W(state)) return ["done", "failed", "running", "queued", "cancelled", "interrupted", "imported", "partial", "raw", "deadmic", "gaps", "single"][i] || (i % 29 === 0 ? "failed" : i % 41 === 0 ? "gaps" : i % 53 === 0 ? "raw" : "done");
  if (state === "vast" && i % 211 === 3) return "running";
  if (state === "vast" && i % 307 === 4) return "queued";
  if (BIG(state)) return i % 71 === 0 ? "failed" : i % 97 === 0 ? "cancelled" : i % 131 === 0 ? "raw" : "done";
  return "done";
}

function item(state, i, count, r) {
  const hero = W(state) && i === 0;
  const spanDays = BIG(state) ? 730 : 60;
  const at = state === "one" ? NOW - 35 * MIN : hero ? NOW - 5 * HOUR : NOW - 6 * HOUR - (i / count) * spanDays * DAY - Math.floor(r() * 3 * HOUR);
  const started = new Date(at - (at % 1000)).toISOString();
  const id = started.slice(0, 19).replace(/[-:]/g, "").replace("T", "-") + (i ? `-${i}` : "");
  const kind = kindOf(state, i);
  let name = state === "one" ? "Daily corta" : hero ? TITLES[0] : TITLES[Math.floor(r() * TITLES.length)];
  if (kind === "raw" || (state !== "one" && i % 17 === 5)) name = `Meeting ${started.slice(0, 10)} ${started.slice(11, 16)}`;
  if (kind === "single") name = "Seguimiento de la factura electrónica";   // the common real shape: one action item, no decision
  const xl = state === "extreme";
  if (xl && i < EXTREME_TITLES.length) name = EXTREME_TITLES[i];
  let duration = state === "one" ? 252000 : hero ? 4 * HOUR : Math.round((2 + r() * r() * 110) * MIN);
  if (xl && i === 1) duration = 14 * HOUR + 5 * MIN;   // a recording left running overnight, and it failed
  if (xl && i === 6) duration = 0;                     // an item the engine has not measured yet
  const stage = { done: "done", failed: "error", running: null, queued: null, cancelled: "cancelled", interrupted: "interrupted", imported: "imported", partial: "partial", raw: null, deadmic: "done", gaps: "done", single: "done" }[kind];
  const processed = ["done", "deadmic", "gaps", "partial", "single"].includes(kind);   // a running or queued job has no results yet
  const out = {
    id, name, started, duration, kind, processed,
    sentenceSummary: processed ? (state === "one" ? "Revisión rápida de bloqueos, sin tareas nuevas." : hero ? "Revisión de la migración de servicios heredados, el impacto en la facturación electrónica y el calendario de la versión 3.4 con todos los equipos implicados" : "Se acordó repartir la migración en tres oleadas y revisar el presupuesto antes del viernes.") : "",
    hasMic: true, hasScreen: kind !== "imported",
    deadTracks: kind === "deadmic" ? ["mic"] : [],
    pipeline: { stage, progress: kind === "partial" ? 0.6 : stage === "done" ? 1 : 0, error: kind === "failed" ? (i % 2 ? LONG_ERROR : null) : null,
      chunksDone: kind === "running" ? (xl ? 412 : 37) : null, chunksTotal: kind === "running" ? (xl ? 900 : 60) : null },
    coverage: kind === "gaps" ? { segments: 412, uncovered: 7, hallucinations: 2 } : processed ? { segments: 60, uncovered: 0, hallucinations: 0 } : null,
  };
  if (xl && i === 6) { delete out.pipeline; out.coverage = null; out.sentenceSummary = ""; out.hasMic = false; out.hasScreen = false; }   // an older folder: no pipeline record at all
  return out;
}

function listFor(state) {
  if (state === "demo") return demoList();
  if (!(state in STATES)) throw Object.assign(new Error(`Unknown data state "${state}". Use worst, empty, one, huge, vast, extreme or demo.`), { status: 400 });
  if (cache[state]) return cache[state];
  const count = STATES[state], r = rng(state.length * 7919), out = [];
  for (let i = 0; i < count; i++) out.push(item(state, i, count, r));
  out.sort((a, b) => b.started.localeCompare(a.started));
  return (cache[state] = out);
}

const publicItem = ({ kind, processed, ...rest }) => rest;

/* ---------- one recording ---------- */

function segmentsFor(it, hero, state) {
  const pool = state === "extreme" ? [...SENTENCES, ...XL_SENTENCES] : SENTENCES;
  const r = rng(it.id.length * 104729 + Number(it.id.slice(-4).replace(/\D/g, "") || 1));
  const n = hero ? 300 : it.processed ? 24 + Math.floor(r() * 40) : ["failed", "raw", "running", "queued"].includes(it.kind) ? 0 : 12;
  const step = n ? it.duration / n : 0;
  return Array.from({ length: n }, (_, k) => {
    const text = pool[Math.floor(r() * pool.length)];
    const japanese = /[぀-ヿ]/.test(text);
    const who = r();   // "1" is the mic (the owner); "0" and "2" are two other voices on the system audio ("3" a third, in "extreme")
    const speaker = state === "extreme" && hero && who >= 0.9 ? "3" : who < 0.45 ? "1" : who < 0.8 ? "0" : "2";
    return { start_ms: Math.round(k * step), end_ms: Math.round((k + 1) * step) - 400, text, speaker, source: "", lang: japanese ? "ja" : /^We /.test(text) ? "en" : "es", flags: r() < 0.03 ? ["hallucination"] : [] };
  });
}

function notesFor(state, it, hero) {
  if (it.kind === "single") return { decisions: [], actions: [{ me: true, task: "cambiar lo que usa por detrás para que la factura se actualice también los fines de semana", at: 279 }] };
  if (state === "one" || !["done", "deadmic", "gaps"].includes(it.kind)) return { decisions: [], actions: [] };
  const r = rng(it.id.length * 15485863);
  const nd = hero ? DECISIONS.length : 1 + Math.floor(r() * 2);
  const na = hero ? 30 : Math.floor(r() * 7);
  const actions = Array.from({ length: na }, (_, k) => ({
    me: k % 3 === 0,   // the engine writes no owner names, only whether an item is the user's own
    task: ACTION_TEXTS[(k * 3 + Math.floor(r() * 3)) % ACTION_TEXTS.length],
    at: k % 7 === 6 ? null : Math.round(((k + 1) / (na + 1)) * (it.duration / 1000)),
  }));
  /* Only the first meeting's decisions carry a time (the engine writes none today), so both shapes are on screen:
     the timed one shows its notches and its "at mm:ss" link, the others show the decision band alone. */
  const decisions = DECISIONS.slice(0, nd).map((text, k) => ({ text, at: hero ? Math.round(((k + 1.5) / (nd + 2)) * (it.duration / 1000)) : null }));
  if (state === "extreme") {   // the first meeting also carries the long, unbreakable and non-Latin items
    decisions.unshift(...XL_DECISIONS.map((text) => ({ text, at: null })));
    if (hero) actions.unshift(...XL_ACTIONS.map((task, k) => ({ me: k % 2 === 0, task, at: Math.round(((k + 1) / 9) * (it.duration / 1000)) })));
    else actions.push({ me: false, task: XL_ACTIONS[it.id.length % XL_ACTIONS.length], at: null });
  }
  return { decisions, actions };
}

function mdFor(it, segs, notes) {
  const paras = [];
  for (let k = 0; k < segs.length; k += 3) {
    const group = segs.slice(k, k + 3);
    /* the engine's shape: a bold stamp, a dash, then the lines */
    paras.push(`<p><strong><a class="ts" data-t="${Math.round(group[0].start_ms / 1000)}" href="#t=${Math.round(group[0].start_ms / 1000)}">[${clock(group[0].start_ms / 1000)}]</a></strong> — ${group.map((s) => esc(s.text)).join(" ")}</p>`);
    if (k % (segs.length > 100 ? 30 : 12) === 0) paras.splice(paras.length - 1, 0, `<h2>${esc(TITLES[(k / 3) % TITLES.length].slice(0, 70))}</h2>`);
  }
  const dec = notes.decisions.length ? `<p><strong>Decisiones:</strong></p><ul>${notes.decisions.map((d) => `<li>${esc(d.text)}${d.at != null ? ` <a class="ts" data-t="${d.at}" href="#t=${d.at}">[${clock(d.at)}]</a>` : ""}</li>`).join("")}</ul>` : "";
  const act = notes.actions.length ? `<p><strong>Acciones:</strong></p><ul>${notes.actions.map((a) => `<li>[ ] <strong>${a.me ? "Alex" : "Otros"}</strong>: ${esc(a.task)}${a.at != null ? ` <a class="ts" data-t="${a.at}" href="#t=${a.at}">[${clock(a.at)}]</a>` : ""}</li>`).join("")}</ul>` : "";
  const none = !dec && !act ? "<p><em>No explicit decisions or action items.</em></p>" : "";
  const table = `<table><thead><tr><th>Transcrito</th><th>Corregido</th><th>Motivo</th></tr></thead><tbody><tr><td>afterhear de nube</td><td><strong>Afterhear</strong></td><td>Nombre del producto</td></tr><tr><td>${esc(URL_TOKEN)}</td><td><strong>${esc(BRANCH)}</strong></td><td>Identificador técnico dictado, sin espacios y con guiones</td></tr></tbody></table>`;
  return `${paras.join("")}<hr><h2>Lo que se pidió y se decidió</h2>${dec}${act}${none}<hr><h2>Notas</h2>${table}`;
}

/* Done marks: the first meeting starts with its second item done; a page's PATCH replaces them for that page. */
const doneOf = (id, hero, index) => (overlay[id]?.actionsDone ?? (hero ? [1] : [])).includes(index);

function detailFor(state, id) {
  if (state === "demo") return demoDetail(id);   // the demo's own meetings, with its own lines and notes
  const it = listFor(state).find((x) => x.id === id);
  if (!it) throw Object.assign(new Error("recording not found"), { status: 404 });
  const hero = W(state) && it.id === listFor(state)[0].id;
  const segs = segmentsFor(it, hero, state), notes = notesFor(state, it, hero);
  const withMd = it.processed;
  const summary = it.processed
    ? { summary: hero ? LONG_SUMMARY : it.kind === "single" ? "Reunión breve para revisar cuándo se emite la factura electrónica y por qué no se actualiza los fines de semana.\n\nDurante unos siete minutos se repasa el cálculo del monto y la forma de pago más conveniente, y se comenta que el proceso que consulta la tasa del banco no corre sábados ni domingos. Se plantea que, si se cambia lo que usa por detrás, la tasa se actualizaría también esos días y la factura saldría con el monto correcto." : "**Resumen.** Se repasó el estado de la migración y se acordó repartirla en tres oleadas.", sentenceSummary: it.sentenceSummary,
      actionItems: notes.actions.map((a, k) => ({ text: a.task, time_ms: a.at != null && a.at % 2 ? a.at * 1000 : null, isMe: a.me, done: doneOf(it.id, hero, k) })) }
    : {};
  /* GET /api/actions lists two items for each of the first four processed meetings, so those meetings carry at least two in their detail
     (a mark a page PATCHes then reaches both). */
  if (W(state) && it.processed && listFor(state).filter((x) => x.processed).slice(0, 4).some((x) => x.id === it.id)) {
    while (summary.actionItems.length < 2) {
      const k = summary.actionItems.length;
      summary.actionItems.push({ text: ACTION_TEXTS[(k + it.id.length) % ACTION_TEXTS.length], time_ms: null, isMe: false, done: doneOf(it.id, hero, k) });
    }
  }
  return {
    ...publicItem(it), ...(overlay[it.id]?.name ? { name: overlay[it.id].name } : {}),
    speakers: overlay[it.id]?.speakers ?? (hero ? (state === "extreme" ? XL_SPEAKERS : { "0": "Rafael" }) : {}),
    meta: {
      recorder: { mic_device: "USB Microphone (USB Audio Class 2.0 High Definition Audio Device)", screen_device: "Speakers (Generic Audio) [Loopback]", dead_tracks: it.deadTracks, ...(it.kind === "deadmic" ? { mic_error: "No audio frames received from the device in the first 1.5 seconds" } : {}) },
      pipeline: { imported: it.kind === "imported" ? "Pensieve:/Users/usuario/Library/Application Support/Pensieve/recordings/2026-09-30_reunion-clientes" : undefined, steps_done: it.processed ? ["asr", "merge", "postprocess", "index"] : [], asr: { backend: "qwen3-asr", model: "Qwen/Qwen3-ASR-1.7B", rtf: 0.081 }, timings_s: { asr: 412.7, postprocess: 96.3, index: 3.1 } },
    },
    summary, segments: segs, md: withMd ? "transcript.corrected.md" : null, hasAudio: it.kind !== "imported",
    _html: withMd ? mdFor(it, segs, notes) : null,
  };
}

/* ---------- search ---------- */

function searchFor(state, q) {
  if (state === "demo") return !q.trim() || /zzz/i.test(q) ? { hits: [], warning: null } : demoSearch(q);
  const xl = state === "extreme";
  const recs = listFor(state).filter((r) => r.processed).slice(0, xl ? 20 : 6);
  if (!q.trim() || /zzz/i.test(q) || !recs.length) return { hits: [], warning: null };
  const hits = [];
  recs.forEach((r, i) => {
    const n = state === "one" ? 1 : xl ? 3 : 1 + (i % 3);
    for (let k = 0; k < n; k++) {
      const long = xl && i === 0 && k === 1 ? `…${"la propuesta sobre " + q + " es repartirlo en tres oleadas y validar cada una con el cliente piloto antes de comunicarlo a los usuarios afectados, ".repeat(7)}…`
        : xl && i === 0 && k === 2 ? `…${XL_TOKEN.replace("Board", q.replace(/\s+/g, "_"))} ${q}${q}${q}${q}${q}${q}${q}${q}…` : "";
      hits.push({ recording_id: r.id, name: r.name, started: r.started, start_ms: (k + 1) * 95000 + i * 1000, end_ms: (k + 1) * 95000 + 40000, score: 1 - i / 10,
        text: long || (k === 0 && i === 0 ? `…lo que acordamos sobre ${q} fue revisar la documentación en ${URL_TOKEN} antes de decidir nada…` : `…entonces sobre ${q} la propuesta es repartirlo en tres oleadas y validar cada una con el cliente piloto antes de comunicarlo…`) });
    }
  });
  return { hits, warning: W(state) ? "Semantic search was unavailable, so these are keyword matches only. Check that the embeddings server is running." : null };
}

/* ---------- settings ---------- */

/* What a page has PUT this session (merged over the base settings), and where the API key stands: ?key=stored starts with one. */
const savedSettings = {};
let keySource = new URLSearchParams(location.search).get("key") === "stored" ? "stored" : "none";
let autostartOn = false;
const merge = (a, b) => { for (const [k, v] of Object.entries(b)) a[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" ? merge({ ...a[k] }, v) : v; return a; };
const settingsFor = (state) => merge(baseSettings(state), savedSettings);

function baseSettings(state) {
  const worst = W(state) || BIG(state);
  return {
    recordings_dir: worst ? "/media/usuario/Almacenamiento-Externo-Reuniones/Afterhear/Grabaciones-Clientes-y-Proveedores/2026/recordings" : "",
    user_name: worst ? "María Fernanda Villanueva-Ortega" : "Alex",
    recorder: { mic_device: worst ? "USB Microphone (USB Audio Class 2.0 High Definition Audio Device)" : "USB Microphone", mic_fallback: "Headphones", output_device: null, record_mic: true, record_system: true, bitrate: "64k" },
    asr: { backend: "qwen3-asr", model: "", fallback_backend: "faster-whisper", language_mode: "auto-es-en", device: "cuda", use_glossary: true },
    embeddings: { base_url: "http://127.0.0.1:11434/v1", model: "nomic-embed-text" },
    llm: { base_url: worst ? "https://gateway.interno.example.com/proveedores/openai-compatible/produccion/v1" : "https://api.openai.com/v1",
      model: state === "extreme" ? "deepseek/deepseek-v4.1-flash-thinking-preview-2026-11-extended-context-128k" : "gpt-4o-mini",
      api_key_file: state === "extreme" ? "~/.config/afterhear/secretos/gateway-interno-produccion-2026/clave-de-solo-lectura-del-gateway.secret" : "", timeout_s: 300 },
    postprocess: { rules_path: state === "extreme" ? "~/Documentos/reglas-de-correccion-con-un-nombre-de-carpeta-muy-largo/rules.md" : "" },
    pipeline: { auto_process: true },
    server: { host: "127.0.0.1", port: 8765 },
  };
}

const DEVICES = {
  inputs: [
    { index: 0, name: "USB Microphone (USB Audio Class 2.0 High Definition Audio Device)", default: true },
    { index: 1, name: "Headphones", default: false },
    { index: 2, name: "Micrófono interno (Realtek High Definition Audio)", default: false },
  ],
  outputs: [
    { index: 3, name: "Altavoces (Realtek High Definition Audio) [Loopback]", default: true },
    { index: 4, name: "Auriculares Bluetooth del equipo de reuniones de la sala 4 (Hands-Free AG Audio) [Loopback]", default: false },
  ],
};

/* ---------- writes ---------- */

const ASK_TEXT = "The migration is set for Friday 28 Nov at 13:00 [1]. You own the rollback runbook, due Thursday [2].";

/* Logged first, then answered in memory or refused. The log is what a test reads; the engine never hears of any of it. */
function write(state, method, p, body) {
  globalThis.__calls.push({ method, path: p, body: body === undefined ? null : JSON.parse(JSON.stringify(body)) });
  const list = listFor(state);
  let m = p.match(/^\/api\/recordings\/([^/]+)$/);
  if (method === "PATCH" && m) {
    const id = decodeURIComponent(m[1]);
    if (!list.some((r) => r.id === id)) throw Object.assign(new Error("recording not found"), { status: 404 });
    const out = {}, o = (overlay[id] = overlay[id] || {});
    for (const key of ["name", "actionsDone", "speakers"]) if (body && key in body) out[key] = o[key] = body[key];
    return out;
  }
  if (method === "POST" && p === "/api/ask") {
    if (state === "demo" && !(body && body.rid)) return demoAsk(body && body.question);   // a question about one meeting keeps the shared shape
    const recs = list.filter((r) => r.processed);
    const first = body && body.rid ? list.find((r) => r.id === body.rid) : recs[0], second = body && body.rid ? first : recs[1] || recs[0];
    if (!first) return { answer: "", citations: [] };
    if (state === "extreme") {   // twelve sources across the newest meetings, and an answer with a path no line can break
      const pool = body && body.rid ? [first] : recs.slice(0, 12);
      const cites = Array.from({ length: 12 }, (_, k) => { const r = pool[k % pool.length]; return { n: k + 1, recording_id: r.id, name: r.name, start_ms: 60000 * (k + 3) + 5000, end_ms: 60000 * (k + 3) + 45000,
        text: k === 0 ? XL_SENTENCES[5] : k === 1 ? XL_SENTENCES[2] : k === 2 ? XL_SENTENCES[0] : "Yo escribo el runbook hoy y lo dejo en el repo antes del jueves." }; });
      return { answer: `La migración queda para el viernes a la una [1], con el documento ${XL_TOKEN} como referencia [2]. ${"El equipo de soporte comunica las ventanas con cinco días hábiles de antelación y publica el calendario completo [3]. ".repeat(6)}\n\n- Tu tarea: el runbook de reversión [4] [5] [6]\n- Pendiente de dirección: ${URL_TOKEN} [7] [8] [9] [10] [11] [12]`, citations: cites };
    }
    return { answer: ASK_TEXT, citations: [
      { n: 1, recording_id: first.id, name: first.name, start_ms: 760000, end_ms: 800000, text: "El viernes a la una. Dejamos el cluster viejo en solo lectura una semana…" },
      { n: 2, recording_id: second.id, name: second.name, start_ms: 786000, end_ms: 820000, text: "Yo escribo el runbook hoy y lo dejo en el repo antes del jueves." }] };
  }
  m = p.match(/^\/api\/recordings\/([^/]+)\/cancel$/);
  if (method === "POST" && m) { cancelled.add(decodeURIComponent(m[1])); return { cancelled: true }; }
  /* Settings: kept in memory for this page load, merged as the engine merges (config._merge). "FAIL" as a name is a refused save. */
  if (method === "PUT" && p === "/api/settings") {
    if (body && body.user_name === "FAIL") throw Object.assign(new Error("Could not write settings.json"), { status: 500 });
    merge(savedSettings, body || {});
    return settingsFor(state);
  }
  if (method === "PUT" && p === "/api/llm/key") {
    if (!body || !String(body.api_key || "").trim()) throw Object.assign(new Error("the API key is empty"), { status: 400 });
    return { key_source: (keySource = "stored") };
  }
  if (method === "DELETE" && p === "/api/llm/key") return { key_source: (keySource = "none") };
  if (method === "POST" && p === "/api/llm/test") return body && body.model === "broken" ? { ok: false, error: "401 Unauthorized from the endpoint" } : { ok: true, latency_s: 0.412, served_model: "deepseek-v4.1-flash" };
  throw Object.assign(new Error(`Fixture data is read-only (${method} ${p} was not sent).`), { status: 405 });
}

/* ---------- the one entry point app.js calls ---------- */

export function answer(state, path, opts = {}) {
  /* offline: the engine does not answer (the "starting" panel); offline-failed: it has not answered for a while (the error panel) */
  if (state === "offline" || state === "offline-failed") throw Object.assign(new Error("Failed to fetch (connection refused by 127.0.0.1:8765)"), { status: 0 });
  const scenario = state;
  if (state === "recording" || state === "silent" || state === "structured" || state === "noactions") state = "worst";
  const method = (opts.method || "GET").toUpperCase();
  const url = new URL(path, "http://fixture.invalid");
  const p = url.pathname;
  listFor(state);   // rejects an unknown state before anything is answered
  if (method !== "GET") return write(state, method, p, opts.body);
  if (p === "/api/state") {
    const jobs = [];
    const list = listFor(state);
    list.forEach((r) => {
      if (cancelled.has(r.id)) return;
      if (r.kind === "running") jobs.push({ recording_id: r.id, steps: ["asr", "merge", "postprocess", "index"], state: "running", stage: "asr", progress: 0.42, error: null });
      if (r.kind === "queued") jobs.push({ recording_id: r.id, steps: ["asr", "merge", "postprocess", "index"], state: "queued", stage: "queued", progress: 0, error: null });
    });
    return { recording: scenario === "recording"
      ? { recording: true, folder: null, elapsed_ms: Number(new URLSearchParams(location.search).get("elapsed")) || 767000, levels: { mic: 0.64, screen: 0.43 } }   // &elapsed=<ms>: a recording someone forgot to stop
      : scenario === "silent"   // a dead mic: app.js backdates the silence so the warning shows at once
      ? { recording: true, folder: null, elapsed_ms: 1421000, levels: { mic: 0, screen: 0.48 } }
      : { recording: false, folder: null, elapsed_ms: 0, levels: { mic: 0, screen: 0 } }, jobs };
  }
  /* Open action items across meetings, in the shape of the engine's GET /api/actions?open=1. */
  if (p === "/api/actions") {
    if (scenario === "noactions") throw Object.assign(new Error("Not Found"), { status: 404 });   // an older engine has no such route
    if (state === "demo") return demoActions();
    /* Built from each meeting's own detail, so a mark a page PATCHes (kept in `overlay`) and the list agree, as they do in the engine: the
       first two action items of the first four processed meetings, minus the ones done (a fixed set: marking one never pulls another in). */
    const open = [], xl = state === "extreme";
    for (const r of listFor(state).filter((x) => x.processed).slice(0, xl ? 12 : 4)) {
      const items = detailFor(state, r.id).summary.actionItems || [];
      (xl ? items.map((_, k) => k) : [0, 1]).forEach((k) => {
        const a = items[k], done = a ? a.done : doneOf(r.id, false, k);   // a meeting with no items of its own (state "one") still lists two
        if (!done) open.push({ rid: r.id, meeting: r.name, started: r.started, index: k, text: a ? a.text : ACTION_TEXTS[(k + r.id.length) % ACTION_TEXTS.length], done: false, ...(a && a.isMe != null ? { isMe: a.isMe } : {}), ...(k === 0 ? { time_ms: 61000 * (r.id.length % 7 + 1) } : {}) });
      });
    }
    return state === "empty" ? [] : open.slice(0, state === "one" ? 1 : xl ? 80 : 7);
  }
  if (p === "/api/storage") {
    const worst = W(state) || BIG(state);
    return { root: worst ? "/media/usuario/Almacenamiento-Externo-Reuniones/Afterhear/Grabaciones-Clientes-y-Proveedores/2026/recordings" : "/home/usuario/Afterhear/recordings",
      recordingsBytes: state === "empty" ? 0 : worst ? 187_400_000_000 : 1_240_000_000, freeBytes: worst ? 4_100_000_000 : 310_000_000_000 };
  }
  if (p === "/api/recordings") return listFor(state).map((r) => (overlay[r.id]?.name ? { ...publicItem(r), name: overlay[r.id].name } : publicItem(r)));
  let m = p.match(/^\/api\/recordings\/([^/]+)\/md$/);
  if (m) {
    const d = detailFor(state, decodeURIComponent(m[1]));
    if (!d._html) throw Object.assign(new Error("no transcript markdown yet"), { status: 404 });
    return { name: d.md, html: d._html + (scenario === "structured" ? '<img src=x onerror="window.fixtureInjected=true"><script>window.fixtureInjected=true</script>' : "") };
  }
  m = p.match(/^\/api\/recordings\/([^/]+)$/);
  if (m) {
    const { _html, ...d } = detailFor(state, decodeURIComponent(m[1]));
    if (scenario === "structured") d.summary.decisions = [{ text: 'Structured <img src=x onerror="window.fixtureInjected=true"> decision', time_ms: 75000 }];
    return d;
  }
  if (p === "/api/search") return searchFor(state, url.searchParams.get("q") || "");
  if (p === "/api/settings") return settingsFor(state);
  if (p === "/api/devices") return DEVICES;
  if (p === "/api/llm") return { base_url: settingsFor(state).llm.base_url, model: "auto", key_source: keySource };
  throw Object.assign(new Error(`No fixture for GET ${p}`), { status: 404 });
}

/* ?tauri=1: the desktop shell's commands, answered in memory and logged like a write (method TAURI, path tauri:<command>). */
const ENGINE_LOG = [
  "09:57:42 asr      loading Qwen3-ASR 1.7B on cuda",
  "09:57:58 asr      chunk 37/60 ok",
  "09:58:09 asr      chunk 39/60 ok",
  "09:58:14 asr      torch.OutOfMemoryError: CUDA out of memory (1.88 GiB)",
  "09:58:14 queue    job 2026-11-25_15-14 marked interrupted",
  "09:58:15 engine   process exited with code 1",
];
export function tauri(cmd, args) {
  globalThis.__calls.push({ method: "TAURI", path: `tauri:${cmd}`, body: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
  if (cmd === "engine_url") return "";
  if (cmd === "engine_status") return { error: null, log_tail: ENGINE_LOG };
  if (cmd === "autostart_get") return autostartOn;
  if (cmd === "autostart_set") { autostartOn = !!(args && args.enabled); return null; }
  return null;   // restart_engine
}
