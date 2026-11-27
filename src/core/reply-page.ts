/**
 * 通用 Web 回复页：/r/:oa_id（所有平台通用，飞书/企微/钉钉的跳转兜底）。
 *
 * 手机浏览器打开后展示 OA 组件，提交走 POST /api/v1/oa/:id/reply。
 * 纯 HTML 内联，不依赖框架。
 */

import type { Component, OaRecord } from "./models.js";

export function replyPageHtml(rec: OaRecord, replyPath: string): string {
  const comps = rec.components;
  const fields = comps.map(renderField).join("");

  const json = (v: unknown) =>
    JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(rec.title)}</title>
<style>
  body{font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;max-width:420px;margin:0 auto;padding:16px;background:#f5f6fa}
  h1{font-size:18px;margin:8px 0}
  .desc{color:#666;margin-bottom:12px}
  .card{background:#fff;border-radius:10px;padding:16px;margin-bottom:12px;box-shadow:0 1px 4px rgba(0,0,0,.06)}
  .f-label{font-weight:600;margin-bottom:6px;display:block}
  .opt{display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid #dfe3ea;border-radius:8px;margin-bottom:8px;cursor:pointer}
  .opt input{margin:0;transform:scale(1.2)}
  input[type=text],textarea{width:100%;padding:10px;border:1px solid #dfe3ea;border-radius:8px;font-size:16px;box-sizing:border-box}
  .btn{display:block;width:100%;padding:12px;background:#3370ff;color:#fff;border:none;border-radius:8px;font-size:16px;cursor:pointer;font-weight:600}
  .btn:disabled{background:#a3bdf8;cursor:not-allowed}
  .err{color:#d54941;margin-top:10px;font-size:14px;display:none}
  .ok{color:#21a642;font-weight:700;margin-top:10px;display:none}
</style>
</head>
<body>
<h1>${esc(rec.title)}</h1>
${rec.description ? `<div class="desc">${esc(rec.description)}</div>` : ""}
<form id="replyForm">
${fields}
<button class="btn" type="submit">提交回复</button>
</form>
<div class="err" id="err"></div>
<div class="ok" id="ok">已提交，可关闭此页 ✅</div>

<script>
const OA = ${json({ oa_id: rec.oa_id, components: comps })};
(function(){
  var form = document.getElementById('replyForm');
  form.addEventListener('submit', async function(e){
    e.preventDefault();
    var data = {};
    OA.components.forEach(function(c){
      if (c.type === 'choice') {
        var checked = form.querySelector('input[name="'+c.name+'"]:checked');
        if (checked) data[c.name] = checked.value;
      } else if (c.type === 'confirm') {
        data[c.name] = checkedConfirm(c.name);
      } else {
        var el = form.querySelector('[name="'+c.name+'"]');
        if (el) data[c.name] = el.value;
      }
    });
    // 必填校验（服务端也会校验）
    for (var i=0;i<OA.components.length;i++){
      var c = OA.components[i];
      var v = data[c.name];
      if (c.required !== false && (v === undefined || v === '')) {
        return showErr('请填写: ' + (c.label || c.name));
      }
    }
    try {
          var r = await fetch('${replyPath}', {
        method: 'POST',
            headers: {'content-type': 'application/json'},
        body: JSON.stringify(data)
      });
      if (!r.ok) {
        var j = await r.json();
        return showErr(j.error || '提交失败');
      }
      document.getElementById('ok').style.display = 'block';
      form.style.display = 'none';
    } catch(err) {
      showErr('网络错误: ' + err.message);
    }
  });
  function checkedConfirm(name){
    var r = form.querySelector('input[name="'+name+'"]:checked');
    return r ? r.value === 'true' : undefined;
  }
  function showErr(msg){
    var el = document.getElementById('err');
    el.textContent = msg; el.style.display = 'block';
  }
})();
</script>
</body>
</html>`;
}

function renderField(c: Component): string {
  const label = `${esc(c.label ?? c.name)}${c.required === false ? "（选填）" : ""}`;
  if (c.type === "choice") {
    const opts = (c.options ?? [])
      .map(
        (o, i) =>
          `<label class="opt"><input type="radio" name="${esc(c.name)}" value="${esc(o.value)}">${esc(o.label)}</label>`,
      )
      .join("");
    return `<div class="card"><span class="f-label">${label}</span>${opts}</div>`;
  }
  if (c.type === "confirm") {
    return `<div class="card"><span class="f-label">${label}</span>
      <label class="opt"><input type="radio" name="${esc(c.name)}" value="true">确认</label>
      <label class="opt"><input type="radio" name="${esc(c.name)}" value="false">取消</label></div>`;
  }
  return `<div class="card"><span class="f-label">${label}</span>
    <input type="text" name="${esc(c.name)}" placeholder="${esc(c.placeholder ?? "")}"></div>`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}