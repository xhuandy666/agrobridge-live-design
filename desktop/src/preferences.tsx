import { useEffect, useState, type FormEvent } from "react";
import { desktop, type Binding, type Preview, type Settings } from "./desktop";

const actions: Record<string, string> = {
  visibility: "显隐字幕", passthrough: "点击穿透", workbench: "询盘工作台", copy: "复制字幕", pause: "暂停或恢复",
};

export function Preferences({ settings, onKeyChange, customer, report }: {
  settings: Settings; onKeyChange: (hasKey: boolean) => void; customer: string; report: (message: string) => void;
}) {
  const [pending, setPending] = useState<Preview | null>(null);
  const [keys, setKeys] = useState<Binding[]>([]);
  const [working, setWorking] = useState(false);
  useEffect(() => { desktop.shortcutSettings().then(setKeys).catch(() => {}); }, []);

  async function run(task: () => Promise<void>) {
    if (working) return;
    setWorking(true);
    try { await task(); } catch (error) { report(String(error)); }
    finally { setWorking(false); }
  }

  function saveKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = new FormData(form).get("credential")?.toString() ?? "";
    form.reset();
    void run(async () => { await desktop.saveKey(value); onKeyChange(true); report("凭据已保存。"); });
  }

  return <section className="preferences" aria-label="凭据与词表">
    <form className="credentials" onSubmit={saveKey}>
      <label htmlFor="key">{settings.team ? "团队访问令牌" : "OpenAI API 密钥"}</label>
      <div>
        <input id="key" type="password" name="credential" autoComplete="off" required
          placeholder={settings.hasKey ? "输入新凭据" : settings.team ? "agb_…" : "sk-…"} />
        <button type="submit" disabled={working}>保存</button>
        {settings.hasKey && <button type="button" disabled={working} onClick={() => run(async () => {
          await desktop.clearKey(); onKeyChange(false); report("凭据已移除。");
        })}>移除</button>}
      </div>
      <p>所选音源会发送到 {settings.team ? "团队网关" : "OpenAI Realtime"}。凭据保存在系统凭据库。</p>
    </form>
    <div className="dictionary-tools">
      <h3>词表</h3>
      <div className="record-actions">
        <button disabled={working} onClick={() => run(async () => setPending(await desktop.previewDictionary("")))}>预览企业词表</button>
        <button disabled={working || !customer.trim()} onClick={() => run(async () => setPending(await desktop.previewDictionary(customer)))}>预览客户词表</button>
      </div>
      <p className="muted">支持 XLSX、XLS 和 UTF-8 CSV。首行包含 product_zh 与 product_en。</p>
      {pending && <div className="preview">
        <p>{pending.file} · {pending.customer || "企业词表"} · {pending.valid} 条有效，{pending.added} 条新增，{pending.duplicates} 条重复</p>
        <p>{pending.ambiguous.length} 个歧义别名，{pending.errors.length} 行无效</p>
        {pending.ambiguous.concat(pending.errors).slice(0, 12).map((item, index) => <small key={index}>{item}</small>)}
        <button disabled={working} onClick={() => run(async () => {
          await desktop.applyDictionary(pending.version);
          setPending(null);
          report("词表已替换，下次开始翻译时生效。");
        })}>用有效词条替换当前版本</button>
        <button className="link-button" onClick={() => setPending(null)}>取消</button>
      </div>}
    </div>
    {keys.length > 0 && <div className="shortcut-tools">
      <h3>全局快捷键</h3>
      {keys.map(({ action, keys, registered }) => <form key={`${action}-${keys}`} onSubmit={(event) => {
        event.preventDefault();
        const value = new FormData(event.currentTarget).get("keys")?.toString() ?? "";
        void run(async () => { setKeys(await desktop.setShortcut(action, value)); report("快捷键已更新。"); });
      }}>
        <label htmlFor={`keys-${action}`}>{actions[action]}</label>
        <input id={`keys-${action}`} name="keys" defaultValue={keys} placeholder="留空可停用" />
        <span className={registered ? "muted" : "attention"}>{registered ? "已注册" : "未注册"}</span>
        <button type="submit" disabled={working}>应用</button>
      </form>)}
    </div>}
  </section>;
}
