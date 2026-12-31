/// <reference types="vite/client" />

import perspective from "@perspective-dev/client";
import viewer from "@perspective-dev/viewer";
import "@perspective-dev/viewer-datagrid";
import "@perspective-dev/viewer/themes/pro-light.css";
import "@perspective-dev/viewer/themes/pro-dark.css";
import "@perspective-dev/viewer/themes/intl/zh.css";
import engineUrl from "@perspective-dev/server/dist/wasm/perspective-server.wasm?url";
import viewerUrl from "@perspective-dev/viewer/dist/wasm/perspective-viewer.wasm?url";

export type GridRow = Record<string, string | number | null>;
export type GridSchema = Record<string, "string" | "float">;

async function wasm(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Perspective HTTP ${response.status}`);
  return response.arrayBuffer();
}

let initialized: Promise<void> | undefined;
async function initialize() {
  // Fetch both before registering either, so a failed asset request can be retried.
  const [engine, display] = await Promise.all([wasm(engineUrl), wasm(viewerUrl)]);
  await viewer.init({ server: engine, viewer: display });
}

// The grid lives in its own shadow tree. The built-in autosizing measures
// leaf labels, which can be much shorter than the parent trading session.
function spaceColumns(element: HTMLElement) {
  const grid = element.querySelector("perspective-viewer-datagrid")?.shadowRoot;
  if (!grid || grid.querySelector("style[data-trades]")) return;
  const style = document.createElement("style");
  style.dataset.trades = "";
  style.textContent = `
    regular-table table tbody :is(.psp-tree-label, .psp-tree-leaf) { min-width: 166px !important; }
    regular-table table tbody td, regular-table table thead .psp-sort-enabled { padding-inline: 18px !important; }
    @media (max-width: 720px) {
      /* When the preset is chosen before WASM finishes loading, the last
         corner cell still carries the width measured before these styles. */
      regular-table table thead .rt-group-corner:has(+ .psp-sort-enabled),
      regular-table table tbody :is(.psp-tree-label, .psp-tree-leaf) {
        min-width: var(--trade-row-min, 166px) !important; padding-inline: 4px !important;
      }
      regular-table table tbody td, regular-table table thead .psp-sort-enabled { padding-inline: 6px !important; }
    }
  `;
  grid.append(style);
  // Keep the grid mounted at full width behind the drawer so opening settings
  // does not squeeze the virtual viewport or discard its current row groups.
  const drawer = document.createElement("style");
  drawer.textContent = `
    @media (max-width: 720px) {
      #app_panel { position: relative; }
      #app_panel > .split-panel-child:has(> #settings_panel) {
        position: absolute !important; inset: 0 !important; z-index: 5;
        width: 100% !important; max-width: none !important; background: var(--psp--background-color);
      }
      #app_panel:has(> .split-panel-child > #settings_panel) #main_column_container { visibility: hidden; }
      #app_panel > .split-panel-divider { display: none !important; }
      #settings_panel { width: 100% !important; max-width: none !important; }
      #settings_close_button { left: auto !important; right: 2px; z-index: 5; }
    }
  `;
  element.shadowRoot?.append(drawer);
}

export async function createGrid(host: HTMLElement, schema: GridSchema) {
  initialized ??= initialize().catch((error) => {
    initialized = undefined;
    throw error;
  });
  await initialized;
  if (!host.isConnected) return;
  const client = await perspective.worker();
  if (!host.isConnected) {
    await client.terminate();
    return;
  }
  const name = "L1 成交切片";
  const table = await client.table(schema, { name }).catch(async (error) => {
    await client.terminate();
    throw error;
  });
  if (!host.isConnected) {
    await client.terminate();
    return;
  }
  const element = document.createElement("perspective-viewer");
  host.append(element);
  let pending = element.load(client);
  let lastRows: readonly GridRow[] | undefined;
  let lastLayout = "", lastTheme = "";
  async function dispose() {
    try { await pending; }
    finally {
      try { await element.delete(); }
      finally {
        try { await table.delete(); }
        finally { await client.terminate(); }
      }
    }
  }
  // Serialize updates with teardown. A stock switch must never render an older
  // slice set after a newer one, or call a deleted WebAssembly viewer.
  function update(rows: readonly GridRow[], layout: string, appearance: string) {
    pending = pending.then(async () => {
      if (!host.isConnected) return;
      if (lastRows !== rows) {
        // Rows are a complete version, including different trades in one second.
        await table.replace(rows);
        lastRows = rows;
      }
      if (lastTheme !== appearance) {
        await element.restoreWorkspace({ theme: appearance === "dark" ? "Pro Dark" : "Pro Light" });
        lastTheme = appearance;
      }
      if (lastLayout !== layout) {
        const config = JSON.parse(layout);
        await element.restore(lastLayout ? config : {
          table: name,
          plugin: "Datagrid",
          plugin_config: { font_size: 13, row_height: 32, edit_mode: "READ_ONLY" },
          columns_config: {
            "股数": { number_format: { minimumFractionDigits: 0, maximumFractionDigits: 0 } },
            "切片数": { number_format: { minimumFractionDigits: 0, maximumFractionDigits: 0 } },
          },
          ...config,
        });
        spaceColumns(element);
        lastLayout = layout;
      }
      await element.flush();
      // Perspective 5.13 reuses the same icon button for opening and closing
      // settings. Leave any label provided by newer viewer releases intact.
      const toggle = element.querySelector("perspective-viewer-tab")?.shadowRoot
        ?.querySelector("button:is(.psp-tab-settings, .psp-tab-close):not([aria-label], [aria-labelledby], [title])");
      if (toggle && !toggle.textContent?.trim()) toggle.setAttribute("aria-label", "切换分组与筛选");
    });
    return pending;
  }
  return { element, update, dispose };
}
