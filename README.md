# Lagless for ChatGPT

A lightweight, zero-dependency Chrome extension (Manifest V3) that reduces scroll stutter and typing lag on long or math-heavy ChatGPT conversations using measured-height CSS `content-visibility` containment and optional idle pre-warming.

> **Disclaimer:** Independent open-source project. Not affiliated with or endorsed by OpenAI.

## Why long ChatGPT threads lag

Long responses—especially threads packed with KaTeX math formulas, tables, or syntax-highlighted code—can leave hundreds of sibling blocks and tens of thousands of uncontained DOM nodes inside the reading scroll host. Every scroll update or keystroke can then trigger expensive forced style recalculations and layout passes across the full subtree.

## How it works

- **Measured-height `content-visibility: auto`:** Before skipping off-screen blocks inside `[data-dil-response] > *` (with a fallback for `article` / `section[data-testid^="conversation-turn-"]` layouts), the script normalizes margin collapsing (`contain: layout style`), batch-reads each block's exact content-box height (subtracting vertical padding and borders), stores it in `--sgpt-h`, and applies `contain-intrinsic-block-size: auto var(--sgpt-h)`. Locking exact heights upfront avoids upward scroll-anchoring jumps and shaking.
- **Scoped layout isolation:** Applies `contain: layout style` to the non-composer message feed wrapper, each `[data-dil-response]`, and `[data-composer-input-layout]`. It intentionally leaves the outer `[data-thread-reading]` scroll host without `contain: layout` so ChatGPT's pinned composer bar stays anchored at the bottom.
- **Zero forced reflow reads during scrolling:** Uses `IntersectionObserverEntry` geometry and `ResizeObserver` cached bounds instead of reading `scrollTop` or `clientHeight` on scroll or animation frames.
- **Optional idle-only pre-warming:** Extra viewport lookahead runs strictly via `requestIdleCallback` (in ~300-node slices after scrolling settles and paused briefly while typing), avoiding contention with active scroll and input frames.
- **Lifecycle handling:**
  - Defers locking actively streaming trailing blocks until inner insertions settle, and avoids mid-stream forced re-measures on those tail blocks.
  - Runs a one-shot re-measure on `document.fonts.ready` when web fonts (such as KaTeX) are still loading during initial capture.
  - Re-measures on scroll-container width changes (window resize, browser zoom, or sidebar toggle) while preserving your reading position using binary search over DOM-ordered tracked blocks.
  - Tracks SPA navigation via parent-chain observers, `popstate`, and the Navigation API so disconnected threads are cleaned up cleanly.
  - Temporarily suspends containment during printing (`beforeprint` / `afterprint`).
- **Non-destructive by design:** Runs strictly in Chrome's `ISOLATED` content-script world without monkey-patching React/DOM prototypes or detaching nodes from the page—so native `Ctrl+F`, `Ctrl+A`, text selection, copy buttons, and accessibility continue to work.

### Why CSS containment instead of DOM detachment?

During Chrome DevTools profiling on long KaTeX-heavy conversations, physically removing and re-inserting off-screen blocks (`replaceChild` with height-matched placeholders) performed *worse* on both scrolling and typing than measured `content-visibility: auto`: re-attaching complex subtrees forced style/layout rebuilds and page observers to re-run on scroll, while keeping a wide mounted buffer left more active math blocks visible while typing. With **Tight** mode active, typing responsiveness matched hiding the feed container (`display: none`) while keeping extension overhead around ~1 ms.

## Installation (Chrome / Chromium)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/alisaimm/lagless-for-chatgpt.git
   ```
2. Open `chrome://extensions` in Chrome, Edge, or Brave.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the repository folder containing `manifest.json`.
5. Refresh any already-open ChatGPT tab.

## Popup controls

Click the toolbar icon on `chatgpt.com` or `chat.openai.com` to access:

- **Enable / Pause toggle:** Instantly turns containment on or off while keeping your current scroll line anchored.
- **Live stats:** Shows tracked/skipped block counts and cached node estimates for the active thread.
- **Idle render buffer presets:**
  - **Tight** *(default — Auto)*: Zero scroll observers; delegates `content-visibility: auto` margins directly to Chrome for the lowest lag.
  - **Medium** *(±1,000 px)*: Pre-renders extra blocks above and below only while idle.
  - **Large** *(±2,200 px)*: Keeps a wider idle-rendered buffer to reduce brief blank repaints on faster scrolls.
- **Re-measure heights:** Re-captures exact block heights on demand if content changes outside normal resize/mutation events.

## Permissions & privacy

Lagless for ChatGPT makes **zero network requests**, includes **no analytics or telemetry**, and never reads or transmits conversation text.

| Permission / Scope | Purpose |
| --- | --- |
| `storage` | Saves your enable toggle and chosen buffer preset locally via `chrome.storage.local`. |
| `activeTab` | Checks whether the current tab is ChatGPT when you open the popup and requests live counts from it. |
| `https://chatgpt.com/*`, `https://chat.openai.com/*` | Injects `content.css` and `content.js` only on ChatGPT pages. |

## Project structure

```text
.
├── manifest.json    # Chrome Extension Manifest V3 config
├── content.css      # Opt-in containment and visibility rules
├── content.js       # Height measurement, observer/lifecycle engine, message handlers
├── popup.html       # Toolbar popup markup
├── popup.css        # Popup styling
├── popup.js         # Popup state, storage updates, and live tab stats
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
├── LICENSE
└── README.md
```

No build step or bundler is required—edit any file, click **Reload** in `chrome://extensions`, and refresh the ChatGPT tab.

## Limitations

- **Fast full-thread scrollbar jumps** can briefly flash blank space while Chrome paints skipped blocks at the landing position. Try **Medium** or **Large** if you prefer a wider cushion for normal flick scrolling.
- **First-party JavaScript and network latency** (model generation speed, ChatGPT's own composer script overhead, or lazy HTML parsing when scrolling into previously unloaded turns) cannot be eliminated by CSS containment alone.
- **DOM changes on ChatGPT:** Targets current structural attributes (`[data-thread-reading]`, `[data-dil-response]`, `[data-composer-input-layout]`) with a fallback selector for legacy turn elements, and fails open if selectors no longer match.

## License

Licensed under the [MIT License](LICENSE).
