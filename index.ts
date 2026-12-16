// Supabase Edge Function: send-order
// 注文依頼を受け取り、価格は products テーブルから取得して再計算 → orders に保存 →
// ①山小商店へ通知 ②お客様へ受付メール（注文内容つき）を Resend 経由で送信します。
//
// secrets: RESEND_API_KEY / SHOP_EMAIL(カンマ区切り可) / FROM_EMAIL / ALLOW_ORIGIN
// （SUPABASE_URL と SUPABASE_SERVICE_ROLE_KEY は自動で入ります）

const env = (k: string) => Deno.env.get(k) || "";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clip = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
const yen = (n: number) => "¥" + n.toLocaleString("ja-JP");
const sb = (path: string, init: RequestInit = {}) =>
  fetch(`${env("SUPABASE_URL")}/rest/v1${path}`, {
    ...init,
    headers: { apikey: env("SUPABASE_SERVICE_ROLE_KEY"), Authorization: `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });

async function sendMail(p: Record<string, unknown>) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env("RESEND_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify(p),
  });
  if (!r.ok) throw new Error(`mail ${r.status}: ${await r.text()}`);
}

Deno.serve(async (req) => {
  const h = {
    "Access-Control-Allow-Origin": env("ALLOW_ORIGIN") || "*",
    "Access-Control-Allow-Headers": "content-type, authorization, apikey",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };
  const res = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { headers: h });
  if (req.method !== "POST") return res({ error: "Method not allowed" }, 405);

  try {
    const b = await req.json();
    if (b.website) return res({ ok: true }); // ハニーポット

    const name = clip(b.name, 80), email = clip(b.email, 120), tel = clip(b.tel, 30);
    const address = clip(b.address, 300), desired = clip(b.desiredDate, 100), memo = clip(b.memo, 1000);
    const req_items = (Array.isArray(b.items) ? b.items : []).slice(0, 50)
      .map((i: any) => ({ id: clip(i.id, 60), qty: Math.max(1, Math.min(99, parseInt(i.qty) || 1)) }))
      .filter((i: any) => i.id);
    if (!name || !tel || !address || !req_items.length || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res({ error: "入力内容をご確認ください" }, 400);
    }

    // 価格・商品名はサーバー側で確定（画面の値は信用しない）
    const idList = req_items.map((i: any) => `"${i.id.replace(/"/g, "")}"`).join(",");
    const pr = await sb(`/products?id=in.(${encodeURIComponent(idList)})&active=eq.true&select=id,name,price`);
    const prods: any[] = await pr.json();
    const lines = req_items.map((i: any) => {
      const p = prods.find((x) => x.id === i.id);
      return p ? { id: p.id, name: p.name, price: p.price, qty: i.qty, sub: p.price * i.qty } : null;
    }).filter(Boolean) as any[];
    if (!lines.length) return res({ error: "商品が見つかりません。ページを再読み込みしてください" }, 400);
    const subtotal = lines.reduce((a, l) => a + l.sub, 0);

    const itemsText = lines.map((l) => `・${l.name}　${yen(l.price)} × ${l.qty} ＝ ${yen(l.sub)}`).join("\n") +
      `\n\n商品小計（税込）：${yen(subtotal)}　※送料は別途`;
    const infoText =
      `【お名前】${name}\n【メール】${email}\n【電話番号】${tel}\n【お届け先住所】\n${address}\n` +
      `【希望する配送日時】${desired || "（指定なし）"}\n【ご要望・備考】\n${memo || "（なし）"}`;

    // 控えとして保存（失敗してもメール送信は続行）
    await sb("/orders", { method: "POST", body: JSON.stringify({ name, email, tel, address, desired_date: desired, memo, items: lines, subtotal }) })
      .catch((e) => console.error("save", e));

    // スプレッドシートへ1行追加（失敗してもメール送信は続行）
    const hook = env("SHEET_WEBHOOK_URL");
    if (hook) {
      await fetch(hook, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ token: env("SHEET_TOKEN"), name, email, tel, address, desired, memo, items: itemsText, subtotal }),
      }).catch((e) => console.error("sheet", e));
    }

    // LINE通知（失敗してもメール送信は続行）。個人情報（住所・電話番号）は載せない
    const lineToken = env("LINE_CHANNEL_TOKEN");
    const lineTo = env("LINE_TO_IDS").split(",").map((v) => v.trim()).filter(Boolean);
    if (lineToken && lineTo.length) {
      const sheetUrl = env("SHEET_URL");
      const text = `【新しい注文依頼】\n${name} 様\n\n${itemsText}\n\n詳細はメール／スプレッドシートをご確認ください。${sheetUrl ? "\n" + sheetUrl : ""}`.slice(0, 4500);
      await Promise.allSettled(lineTo.map((to) =>
        fetch("https://api.line.me/v2/bot/message/push", {
          method: "POST", signal: AbortSignal.timeout(8000),
          headers: { Authorization: `Bearer ${lineToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
        }).then(async (r) => { if (!r.ok) console.error("line", r.status, await r.text()); })
      ));
    }

    const pre = (t: string) => `<pre style="font-family:inherit;font-size:14px;line-height:1.8;white-space:pre-wrap">${esc(t)}</pre>`;
    const from = env("FROM_EMAIL");
    const shop = env("SHOP_EMAIL").split(",").map((s) => s.trim()).filter(Boolean);

    await sendMail({
      from, to: shop, reply_to: email,
      subject: `【注文依頼】${name} 様（${lines.length}品目・${yen(subtotal)}）`,
      html: pre(`新しい注文依頼が届きました。在庫・加工状況と送料を確認のうえ、お客様へ合計金額をご案内ください。\n（このメールに返信するとお客様宛てになります）\n\n■ ご希望の商品\n${itemsText}\n\n■ お客様情報\n${infoText}`),
    });
    await sendMail({
      from, to: [email], reply_to: shop, // 返信は店舗の受信アドレスへ届く
      subject: "【山小商店】ご注文依頼を受け付けました",
      html: pre(`${name} 様\n\nこのたびは山小商店にご注文のご依頼をいただき、ありがとうございます。\n以下の内容で受け付けました。\n\n■ ご希望の商品\n${itemsText}\n\n■ ご入力内容\n${infoText}\n\n【今後の流れ】\n山小商店で在庫・加工状況と送料を確認し、合計金額を改めてメールでご案内します。\nご注文はその後の決済をもって確定となります。\n\nご不明点はこのメールへそのままご返信ください。\n本メールにお心当たりがない場合は、お手数ですが破棄してください。`),
    });
    return res({ ok: true });
  } catch (e) {
    console.error(e);
    return res({ error: "送信に失敗しました" }, 500);
  }
});
