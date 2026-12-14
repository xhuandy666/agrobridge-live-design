import { useEffect, useState, type FormEvent } from "react";
import { desktop, type Binding, type Preview, type Settings } from "./desktop";
import { Segmented, Slider, Switch } from "./ui";

export type Display = {
  theme: "auto" | "light" | "dark";
  textSize: "small" | "normal" | "large";
  english: boolean;
  opacity: number;
};

const actions: Record<string, string> = {
  visibility: "显隐字幕",
  passthrough: "点击穿透",
  workbench: "询盘工作台",
  copy: "复制字幕",
  pause: "暂停或恢复",
};

const sizes = [
  { value: "small", label: "小" },
  { value: "normal", label: "标准" },
  { value: "large", label: "大" },
] as const;

const themes = [
  { value: "auto", label: "自动" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
] as const;

export function SettingsSheet({ settings, customer, locked, vocabulary, display, onDisplay, onKeyChange, report }: {
  settings: Settings;
  customer: string;
  locked: boolean;
  vocabulary: { version: string; entries: number } | null;
  display: Display;
  onDisplay: (patch: Partial<Display>) => void;
  onKeyChange: (hasKey: boolean) => void;
  report: (message: string) => void;
}) {
  const [pending, setPending] = useState<Preview | null>(null);
  const [keys, setKeys] = useState<Binding[]>([]);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    desktop.shortcutSettings().then(setKeys).catch(() => {});
  }, []);

  async function run(task: () => Promise<void>) {
    if (working) return;
    setWorking(true);
    try {
      await task();
    } catch (error) {
      report(String(error));
    } finally {
      setWorking(false);
    }
  }

  function saveKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = new FormData(form).get("credential")?.toString() ?? "";
    form.reset();
    void run(async () => {
      await desktop.saveKey(value);
      onKeyChange(true);
      report("凭据已保存。");
    });
  }

  return (
    <>
      <div className="group-title">显示</div>
      <div className="group">
        <div className="row">
          <span className="k">字号</span>
          <Segmented label="字幕字号" value={display.textSize} options={sizes} onChange={(textSize) => onDisplay({ textSize })} />
        </div>
        <div className="row">
          <span className="k">窗口透明度</span>
          <Slider label="窗口透明度" value={display.opacity} min={40} max={98} onChange={(opacity) => onDisplay({ opacity })} />
          <span className="value">{display.opacity}%</span>
        </div>
        <div className="row">
          <span className="k">英文核对</span>
          <span className="value">在字幕下显示英文转写</span>
          <Switch label="英文核对" checked={display.english} onChange={(english) => onDisplay({ english })} />
        </div>
        <div className="row">
          <span className="k">主题</span>
          <Segmented label="主题" value={display.theme} options={themes} onChange={(theme) => onDisplay({ theme })} />
        </div>
      </div>

      {!locked && (
        <>
          <div className="group-title">凭据</div>
          <form className="group" onSubmit={saveKey}>
            <div className="row">
              <label className="k" htmlFor="key">{settings.team ? "团队访问令牌" : "OpenAI API 密钥"}</label>
              <input
                className="field"
                id="key"
                type="password"
                name="credential"
                autoComplete="off"
                required
                maxLength={190}
                placeholder={settings.hasKey ? "输入新凭据" : settings.team ? "agb_…" : "sk-…"}
              />
              <button className="btn small" type="submit" disabled={working}>保存</button>
              {settings.hasKey && (
                <button
                  className="btn small"
                  type="button"
                  disabled={working}
                  onClick={() => run(async () => {
                    await desktop.clearKey();
                    onKeyChange(false);
                    report("凭据已移除。");
                  })}
                >
                  移除
                </button>
              )}
            </div>
            <div className="row note">
              所选音源会发送到 {settings.team ? "团队网关" : "OpenAI Realtime"}。凭据保存在系统凭据库。
            </div>
          </form>

          <div className="group-title">词表</div>
          <div className="group">
            <div className="row">
              <span className="k">当前版本</span>
              <span className="value ellipsis" title={vocabulary?.version}>
                {vocabulary ? `${vocabulary.entries} 条 · ${vocabulary.version}` : "下次开始翻译时加载"}
              </span>
            </div>
            <div className="row">
              <span className="k">导入</span>
              <button className="btn small" disabled={working} onClick={() => run(async () => setPending(await desktop.previewDictionary("")))}>
                预览企业词表
              </button>
              <button
                className="btn small"
                disabled={working || !customer.trim()}
                title={customer.trim() ? undefined : "先填写客户名称"}
                onClick={() => run(async () => setPending(await desktop.previewDictionary(customer)))}
              >
                预览客户词表
              </button>
            </div>
            <div className="row note">支持 XLSX、XLS 和 UTF-8 CSV，首行包含 product_zh 与 product_en。</div>
            {pending && (
              <>
                <div className="row">
                  <span className="k">文件</span>
                  <span className="value ellipsis" title={pending.file}>{pending.file} · {pending.customer || "企业词表"}</span>
                </div>
                <div className="row">
                  <span className="k">结果</span>
                  <span className="value">{pending.valid} 条有效 · {pending.added} 条新增 · {pending.duplicates} 条重复</span>
                </div>
                <div className="row">
                  <span className="k">问题</span>
                  <span className="value">{pending.ambiguous.length} 个歧义别名 · {pending.errors.length} 行无效</span>
                </div>
                {pending.ambiguous.concat(pending.errors).slice(0, 12).map((item, index) => (
                  <div className="row note" key={index}>{item}</div>
                ))}
                <div className="row">
                  <span className="k" />
                  <button
                    className="btn small primary"
                    disabled={working}
                    onClick={() => run(async () => {
                      await desktop.applyDictionary(pending.version);
                      setPending(null);
                      report("词表已替换，下次开始翻译时生效。");
                    })}
                  >
                    用有效词条替换当前版本
                  </button>
                  <button className="btn small" onClick={() => setPending(null)}>取消</button>
                </div>
              </>
            )}
          </div>

          {keys.length > 0 && (
            <>
              <div className="group-title">全局快捷键</div>
              <div className="group">
                {keys.map(({ action, keys: combo, registered }) => (
                  <form
                    className="row"
                    key={`${action}-${combo}`}
                    onSubmit={(event) => {
                      event.preventDefault();
                      const value = new FormData(event.currentTarget).get("keys")?.toString() ?? "";
                      void run(async () => {
                        setKeys(await desktop.setShortcut(action, value));
                        report("快捷键已更新。");
                      });
                    }}
                  >
                    <label className="k" htmlFor={`keys-${action}`}>{actions[action] ?? action}</label>
                    <input className="field keys" id={`keys-${action}`} name="keys" defaultValue={combo} placeholder="留空可停用" />
                    <span className={registered ? "value" : "attention"}>{registered ? "已注册" : "未注册"}</span>
                    <button className="btn small" type="submit" disabled={working}>应用</button>
                  </form>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
