window.__ModuleLoader__.load({
  id: "@local/chllm-sota",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const NS = "chllm-sota";
    const DEFAULT_ITEM_ID = "kimi";

    const dictionaries = {
      zh: {
        panel: "多模型协作",
        intro: "简介",
        introPlaceholder: "简介内容占位",
        avatar: "头像",
        portraitPlaceholder: "角色大图占位",
        modelsLabel: "使用的模型",
        modelsPlaceholder: "模型名称占位",
        biographyLabel: "角色介绍",
        biographyPlaceholder: "角色口吻介绍占位",
        configLabel: "配置检测",
        configPlaceholder: "配置检测结果占位",
        kimi: "Kimi 娘",
        deepseek: "DeepSeek 娘",
        minimax: "MiniMax 娘"
      },
      en: {
        panel: "Multi-model collaboration",
        intro: "Intro",
        introPlaceholder: "Intro placeholder",
        avatar: "Avatar",
        portraitPlaceholder: "Character image placeholder",
        modelsLabel: "Models used",
        modelsPlaceholder: "Model name placeholder",
        biographyLabel: "Character intro",
        biographyPlaceholder: "First-person intro placeholder",
        configLabel: "Configuration check",
        configPlaceholder: "Configuration-check result placeholder",
        kimi: "Kimi 娘",
        deepseek: "DeepSeek 娘",
        minimax: "MiniMax 娘"
      }
    };

    const navigationItems = [
      { id: "intro", key: "intro", hasAvatar: false },
      { id: "kimi", key: "kimi", hasAvatar: true },
      { id: "deepseek", key: "deepseek", hasAvatar: true },
      { id: "minimax", key: "minimax", hasAvatar: true }
    ];

    const css = `
      .chllm-sota-page {
        display: flex;
        flex: 1 1 auto;
        width: 100%;
        height: 100%;
        min-width: 0;
        min-height: 0;
        overflow: hidden;
        color: var(--dsw-alias-label-primary);
        background: var(--dsw-alias-bg-base);
        font-size: 14px;
        line-height: 1.6;
      }

      .chllm-sota-nav {
        display: flex;
        flex: 0 0 200px;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
        min-height: 0;
        padding: 24px 16px 24px 24px;
        overflow: auto;
        border-right: 1px solid var(--dsw-alias-border-l1);
        box-sizing: border-box;
      }

      .chllm-sota-nav-item {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 6px 8px;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }

      .chllm-sota-nav-item:hover {
        background: var(--dsw-alias-bg-layer-1);
      }

      .chllm-sota-nav-item[aria-current="page"] {
        background: var(--dsw-alias-bg-layer-2);
        font-weight: 600;
      }

      .chllm-sota-nav-item:focus-visible {
        outline: 2px solid var(--dsw-alias-border-l2);
        outline-offset: 2px;
      }

      .chllm-sota-avatar {
        display: inline-flex;
        flex: 0 0 28px;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: 1px dashed var(--dsw-alias-border-l2);
        border-radius: 50%;
        box-sizing: border-box;
        color: var(--dsw-alias-label-secondary);
        font-size: 10px;
        line-height: 1;
      }

      .chllm-sota-info {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        padding: 24px;
        overflow: auto;
        box-sizing: border-box;
      }

      .chllm-sota-heading {
        margin: 0 0 16px;
        font-size: 18px;
        font-weight: 600;
        line-height: 1.4;
      }

      .chllm-sota-character {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-start;
        gap: 24px;
      }

      .chllm-sota-portrait {
        display: flex;
        flex: 0 0 240px;
        align-items: center;
        justify-content: center;
        max-width: 100%;
        aspect-ratio: 3 / 4;
        padding: 12px;
        border: 1px dashed var(--dsw-alias-border-l2);
        border-radius: 8px;
        box-sizing: border-box;
        color: var(--dsw-alias-label-secondary);
        text-align: center;
      }

      .chllm-sota-details {
        display: flex;
        flex: 1 1 320px;
        flex-direction: column;
        gap: 16px;
        min-width: 0;
      }

      .chllm-sota-section h3 {
        margin: 0 0 4px;
        font-size: inherit;
        font-weight: 600;
      }

      .chllm-sota-placeholder {
        margin: 0;
        color: var(--dsw-alias-label-secondary);
      }

      @media (max-width: 720px) {
        .chllm-sota-nav {
          flex-basis: 150px;
          padding: 24px 8px 24px 12px;
        }

        .chllm-sota-info {
          padding: 24px 16px;
        }
      }
    `;

    function PanelIcon({ size }) {
      const edge = typeof size === "number" ? size : 16;
      return h(
        "svg",
        {
          width: edge,
          height: edge,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          "aria-hidden": true
        },
        h("rect", { x: 4, y: 4, width: 16, height: 16, rx: 2 })
      );
    }

    function PlaceholderSection({ label, value }) {
      return h(
        "section",
        { className: "chllm-sota-section" },
        h("h3", null, label),
        h("p", { className: "chllm-sota-placeholder" }, value)
      );
    }

    function Content({ item, tx }) {
      if (item.id === "intro") {
        return h("p", { className: "chllm-sota-placeholder" }, tx("introPlaceholder"));
      }

      return h(
        "div",
        { className: "chllm-sota-character" },
        h(
          "div",
          {
            className: "chllm-sota-portrait",
            role: "img",
            "aria-label": tx("portraitPlaceholder")
          },
          tx("portraitPlaceholder")
        ),
        h(
          "div",
          { className: "chllm-sota-details" },
          h(PlaceholderSection, {
            label: tx("modelsLabel"),
            value: tx("modelsPlaceholder")
          }),
          h(PlaceholderSection, {
            label: tx("biographyLabel"),
            value: tx("biographyPlaceholder")
          }),
          h(PlaceholderSection, {
            label: tx("configLabel"),
            value: tx("configPlaceholder")
          })
        )
      );
    }

    function Page({ t }) {
      const [activeItemId, setActiveItemId] = React.useState(DEFAULT_ITEM_ID);
      const activeItem =
        navigationItems.find((item) => item.id === activeItemId) || navigationItems[1];
      const tx =
        typeof t === "function"
          ? t
          : (key) => dictionaries.zh[key] || dictionaries.en[key] || key;

      return h(
        "div",
        { className: "chllm-sota-page" },
        h("style", { dangerouslySetInnerHTML: { __html: css } }),
        h(
          "nav",
          { className: "chllm-sota-nav", "aria-label": tx("panel") },
          navigationItems.map((item) =>
            h(
              "button",
              {
                key: item.id,
                type: "button",
                className: "chllm-sota-nav-item",
                "aria-current": activeItem.id === item.id ? "page" : undefined,
                onClick: () => setActiveItemId(item.id)
              },
              item.hasAvatar
                ? h(
                    "span",
                    { className: "chllm-sota-avatar", "aria-hidden": true },
                    tx("avatar")
                  )
                : null,
              h("span", null, tx(item.key))
            )
          )
        ),
        h(
          "div",
          { className: "chllm-sota-info" },
          h("h2", { className: "chllm-sota-heading" }, tx(activeItem.key)),
          h(Content, { item: activeItem, tx })
        )
      );
    }

    function apply(ctx) {
      ctx.effect(
        () => ctx.locale.register(NS, dictionaries),
        "chllm-sota: dictionaries"
      );
      const t = ctx.locale.bind(NS);

      ctx.slots.inject("main", () =>
        ctx.slots.register(
          { name: "main", key: "chllm-sota", locale: NS },
          Page
        )
      );

      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: "chllm-sota",
            order: 20,
            label: () => t("panel")
          },
          PanelIcon
        )
      );
    }

    return {
      inject: ["slots", "locale"],
      apply
    };
  }
});
