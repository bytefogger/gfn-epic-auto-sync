let gameTitles = ['Evil Dead: The Game']; // ← fill this with your list of game titles

const DEFAULT_ACTION_DELAY_MS = 4000;
const SEARCH_DELAY_MS = DEFAULT_ACTION_DELAY_MS;
const POST_ACTION_NEXT_GAME_DELAY_MS = DEFAULT_ACTION_DELAY_MS;
const PANEL_POLL_INTERVAL_MS = 500;
const EPIC_CHIP_SWITCH_DELAY_MS = 3500;
const MENU_OPEN_DELAY_MS = 1000;
const STORE_SWITCH_SETTLE_DELAY_MS = 2000;
const POST_OWNERSHIP_SYNC_TIMEOUT_MS = 120000;
const POST_STORE_SELECTION_TIMEOUT_MS = 30000;
const POST_CONTINUE_DONE_TIMEOUT_MS = 30000;
const CATALOG_PAGE_TIMEOUT_MS = 30000;
const ROUTE_NAVIGATION_TIMEOUT_MS = 90000;
const FILTER_CONTROL_TIMEOUT_MS = 10000;
const GAMES_GRID_ROUTE = "/layout/games/gameSectionGrid";

let stopFlag = false;

const addedGames = [];
const unavailableGames = [];
const alreadyMarkedGames = [];
const needsReviewGames = [];
const failedGames = [];
const catalogErrors = [];
let gfn;

// Helper: robust visibility check for animated elements
const isVisible = (el) => el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0);
const normalizeTitle = title => String(title || "")
  .toLowerCase()
  .replace(/[^\w\s]/g, " ")
  .replace(/\s+/g, " ")
  .trim();
const isEpicGame = game => game.variants?.some(
  variant => String(variant.appStore).toUpperCase() === "EPIC"
);
const getEpicVariant = game => game.variants?.find(
  variant => String(variant.appStore).toUpperCase() === "EPIC"
);
const isExpansionPanelExpanded = panel => {
  if (!panel) return false;
  const header = panel.querySelector("mat-expansion-panel-header");
  return panel.classList.contains("mat-expanded") ||
    header?.classList.contains("mat-expanded") ||
    header?.getAttribute("aria-expanded") === "true" ||
    panel.getAttribute("aria-expanded") === "true";
};

// Ctrl+C to cancel mid-run
document.addEventListener("keydown", e => {
  if (e.ctrlKey && e.key.toLowerCase() === "c") {
    stopFlag = true;
    console.warn("[GFN] 🛑 Cancelled by user");
  }
});

// ─── ➋ NETWORK HOOK (XHR + FETCH) ────────────────────────────────────────
window.latestSearchResult = null;
let latestAppsResponse = null;
let appsResponseSequence = 0;
let catalogResponseHandler = null;

const recordGraphqlResponse = json => {
  const apps = json?.data?.apps;
  if (!Array.isArray(apps?.items)) return;

  window.latestSearchResult = apps.items;
  const sequence = ++appsResponseSequence;
  latestAppsResponse = { apps, sequence };
  if (catalogResponseHandler) catalogResponseHandler(latestAppsResponse);
};

(function(open) {
  XMLHttpRequest.prototype.open = function(method, url) {
    this._url = url;
    return open.apply(this, arguments);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function(body) {
    this.addEventListener("load", () => {
      if (this._url?.includes("graphql")) {
        recordGraphqlResponse(JSON.parse(this.responseText));
      }
    });
    return origSend.apply(this, arguments);
  };
})(XMLHttpRequest.prototype.open);

const origFetch = window.fetch;
window.fetch = async function(...args) {
  const response = await origFetch.apply(this, args);
  const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
  if (url.includes("graphql")) {
    response.clone().text().then(text => {
      recordGraphqlResponse(JSON.parse(text));
    });
  }
  return response;
};

// ─── ➌ MAIN LOGIC ─────────────────────────────────────────────────────────
gfn = {
  searchInput: null,
  pendingTitles: [],
  epicCatalog: [],
  catalogPageError: null,

  findEpicFilterControl() {
    return Array.from(document.querySelectorAll("mat-checkbox.filter-checkbox"))
      .find(control => {
        if (!isVisible(control) || control.closest("[inert]")) return false;
        const expansionPanel = control.closest("mat-expansion-panel");
        if (
          expansionPanel?.getAttribute("aria-expanded") === "false" &&
          !isExpansionPanelExpanded(expansionPanel)
        ) return false;
        return normalizeTitle(control.innerText || control.textContent)
          .includes("epic games store");
      }) || null;
  },

  async getEpicFilterControl() {
    let control = this.findEpicFilterControl();
    if (control) return control;

    const filterDrawerOpen = () => Array.from(document.querySelectorAll('button[aria-label]'))
      .some(button =>
        isVisible(button) &&
        normalizeTitle(button.getAttribute("aria-label")) === "close filter"
      );
    if (!filterDrawerOpen()) {
      const trigger = this.findStoreFilterTrigger();
        if (!trigger) return null;
      trigger.click();
    }

    const deadline = Date.now() + FILTER_CONTROL_TIMEOUT_MS;
    let expansionClicked = false;
    while (Date.now() < deadline) {
      control = this.findEpicFilterControl();
      if (control) return control;

      const storesHeader = Array.from(document.querySelectorAll("mat-expansion-panel-header"))
        .filter(isVisible)
        .find(header => normalizeTitle(
          header.getAttribute("aria-label") || header.innerText || header.textContent
        ) === "game stores");
      if (storesHeader && !expansionClicked) {
        const expanded = isExpansionPanelExpanded(
          storesHeader.closest("mat-expansion-panel")
        );
        if (!expanded) storesHeader.click();
        expansionClicked = true;
      }

      await new Promise(resolve => setTimeout(resolve, PANEL_POLL_INTERVAL_MS));
    }
    return null;
  },

  findStoreFilterTrigger() {
    return Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(isVisible)
      .find(control => {
        const label = normalizeTitle(
          control.getAttribute("aria-label") || control.innerText || control.textContent
        );
        return !label.includes("epic") && /\b(store|platform|filter)\b/.test(label);
      }) || null;
  },

  epicFilterIsSelected(control) {
    const checkbox = control.querySelector('input[type="checkbox"]');
    if (checkbox) return checkbox.checked;
    const ariaChecked = control.getAttribute("aria-checked");
    if (ariaChecked === "true") return true;
    if (ariaChecked === "false") return false;
    return null;
  },

  async waitForAppsResponse(afterSequence) {
    const deadline = Date.now() + CATALOG_PAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (stopFlag) throw new Error("Stopped while waiting for the Epic catalog response");
      if (latestAppsResponse && latestAppsResponse.sequence > afterSequence) {
        return latestAppsResponse;
      }
      await new Promise(resolve => setTimeout(resolve, PANEL_POLL_INTERVAL_MS));
    }
    throw new Error("Timed out waiting for an Epic catalog response after changing the store filter");
  },

  async clickEpicFilter(control) {
    const previousSequence = appsResponseSequence;
    const checkbox = control.matches('input[type="checkbox"]')
      ? control
      : control.querySelector('input[type="checkbox"]');
    (checkbox || control).click();
    return this.waitForAppsResponse(previousSequence);
  },

  isEpicCatalogResponse(response) {
    const apps = response?.apps;
    return Array.isArray(apps?.items) &&
      apps.items.length > 0 &&
      apps.items.every(game => typeof game.title === "string" && game.title.trim() && isEpicGame(game)) &&
      typeof apps.pageInfo?.hasNextPage === "boolean" &&
      apps.pageInfo.endCursor != null;
  },

  async applyEpicStoreFilter() {
    let control = await this.getEpicFilterControl();
    if (!control) {
      throw new Error('Could not find a visible "Epic Games Store" filter control');
    }

    const selected = this.epicFilterIsSelected(control);
    if (selected === true) {
      await this.clickEpicFilter(control);
      control = await this.getEpicFilterControl();
      if (!control) throw new Error("Epic Games Store filter disappeared after being toggled off");
    }

    const response = await this.clickEpicFilter(control);
    if (!this.isEpicCatalogResponse(response)) {
      throw new Error(
        "The store filter response was not a paginated, Epic-only catalog; stopping to avoid misclassifying games"
      );
    }
    return response;
  },

  getCatalogScrollTarget() {
    const firstTile = document.querySelector("gfn-game-tile");
    let element = firstTile;
    while (element && element !== document.body) {
      const style = window.getComputedStyle(element);
      if (
        element.scrollHeight > element.clientHeight + 10 &&
        /(auto|scroll)/.test(style.overflowY)
      ) {
        return element;
      }
      element = element.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  },

  async waitForNextCatalogPage(pages, previousPageCount) {
    const scrollTarget = this.getCatalogScrollTarget();
    const deadline = Date.now() + CATALOG_PAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (stopFlag) throw new Error("Stopped while loading the Epic catalog");
      if (this.catalogPageError) throw this.catalogPageError;
      if (pages.length > previousPageCount) return;

      scrollTarget.scrollTop = scrollTarget.scrollHeight;
      scrollTarget.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, PANEL_POLL_INTERVAL_MS));
    }
    throw new Error("Timed out waiting for the next Epic catalog page");
  },

  async loadEpicCatalog() {
    const firstPage = await this.applyEpicStoreFilter();
    const pages = [firstPage];
    const seenCursors = new Set([String(firstPage.apps.pageInfo.endCursor)]);
    this.catalogPageError = null;
    const expectedCount = Number(
      firstPage.apps.pageInfo.totalCount ?? firstPage.apps.numberSupported
    );

    catalogResponseHandler = response => {
      if (!this.isEpicCatalogResponse(response)) {
        this.catalogPageError = new Error(
          "Received a non-Epic or incomplete app page while loading the filtered catalog"
        );
        return;
      }
      const cursor = String(response.apps.pageInfo.endCursor);
      if (seenCursors.has(cursor)) return;
      seenCursors.add(cursor);
      pages.push(response);
    };

    try {
      while (pages[pages.length - 1].apps.pageInfo.hasNextPage) {
        const previousPageCount = pages.length;
        await this.waitForNextCatalogPage(pages, previousPageCount);
      }
    } finally {
      catalogResponseHandler = null;
    }

    const catalogById = new Map();
    for (const page of pages) {
      for (const game of page.apps.items) {
        const key = String(game.id ?? game.appId ?? normalizeTitle(game.title));
        catalogById.set(key, game);
      }
    }

    if (Number.isFinite(expectedCount) && expectedCount !== catalogById.size) {
      throw new Error(
        `Epic catalog pagination was incomplete: received ${catalogById.size} unique games; expected ${expectedCount}`
      );
    }
    if (pages[pages.length - 1].apps.pageInfo.hasNextPage) {
      throw new Error("Epic catalog pagination ended before the final page");
    }

    this.epicCatalog = [...catalogById.values()];
    return this.epicCatalog;
  },

  classifyInputTitles(titles) {
    const catalogByTitle = new Map();
    for (const game of this.epicCatalog) {
      const key = normalizeTitle(game.title);
      if (!catalogByTitle.has(key)) catalogByTitle.set(key, []);
      catalogByTitle.get(key).push(game);
    }

    const seenInputTitles = new Set();
    const queue = [];
    for (const title of titles) {
      const key = normalizeTitle(title);
      if (seenInputTitles.has(key)) {
        needsReviewGames.push({ title, reason: "Duplicate input title; only the first occurrence will be processed" });
        continue;
      }
      seenInputTitles.add(key);

      const matches = catalogByTitle.get(key) || [];
      if (matches.length === 0) {
        unavailableGames.push(title);
        continue;
      }
      if (matches.length > 1) {
        needsReviewGames.push({ title, reason: "Title matches multiple Epic catalog entries" });
        continue;
      }

      const game = matches[0];
      const variant = getEpicVariant(game);
      const status = variant?.gfn?.library?.status;
      if (status === "NOT_OWNED") {
        queue.push(game.title);
      } else if (status === "MANUAL") {
        alreadyMarkedGames.push(game.title);
      } else {
        needsReviewGames.push({
          title,
          reason: `Unrecognized Epic library status: ${status || "missing"}`
        });
      }
    }
    this.pendingTitles = queue;
  },

  findAllGamesNavigationControl() {
    return Array.from(document.querySelectorAll(
      'a[href*="gameSectionGrid"], button, [role="button"]'
    )).filter(isVisible).find(control => {
      const label = normalizeTitle(
        control.getAttribute("aria-label") || control.innerText || control.textContent
      );
      const href = control.getAttribute("href") || "";
      return href.includes("gameSectionGrid") || label === "all games";
    }) || null;
  },

  currentGamesRoute() {
    return decodeURIComponent(window.location.hash)
      .replace(/^#/, "")
      .split("?")[0]
      .replace(/\/+$/, "");
  },

  isGamesGridPageVisible() {
    const searchInput = document.querySelector("input.search-input");
    const firstTile = document.querySelector("gfn-game-tile");
    const detailsPanel = document.querySelector("gfn-game-details-actions");
    return isVisible(searchInput) &&
      isVisible(firstTile) &&
      !isVisible(detailsPanel);
  },

  async waitForGamesGridRoute(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (stopFlag) throw new Error("Stopped while navigating to the All Games page");
      const urlMatches = this.currentGamesRoute() === GAMES_GRID_ROUTE;
      const gridVisible = this.isGamesGridPageVisible();
      if (urlMatches || gridVisible) return true;
      await new Promise(resolve => setTimeout(resolve, PANEL_POLL_INTERVAL_MS));
    }
    const urlMatches = this.currentGamesRoute() === GAMES_GRID_ROUTE;
    const gridVisible = this.isGamesGridPageVisible();
    return urlMatches || gridVisible;
  },

  async ensureGamesGridRoute() {
    const hash = () => decodeURIComponent(window.location.hash).replace(/\/+$/, "");
    const gameDetailsOpen = () => isVisible(
      document.querySelector("gfn-game-details-actions")
    );
    const atCleanGridRoute = () =>
      this.currentGamesRoute() === GAMES_GRID_ROUTE &&
      hash() === `#${GAMES_GRID_ROUTE}`;

    if (atCleanGridRoute() && !gameDetailsOpen()) return;

    const navigationControl = this.findAllGamesNavigationControl();
    if (navigationControl) {
      navigationControl.click();
      await this.waitForGamesGridRoute(5000);
    }

    if (!atCleanGridRoute()) {
      window.location.hash = `#${GAMES_GRID_ROUTE}`;
      const routeReady = await this.waitForGamesGridRoute(ROUTE_NAVIGATION_TIMEOUT_MS);
      if (
        !routeReady &&
        this.currentGamesRoute() !== GAMES_GRID_ROUTE &&
        !this.isGamesGridPageVisible()
      ) {
        throw new Error("Timed out waiting for the All Games route");
      }
    }

    if (gameDetailsOpen()) {
      const closeDetailsButton = Array.from(document.querySelectorAll('button[aria-label]'))
        .find(button =>
          isVisible(button) &&
          normalizeTitle(button.getAttribute("aria-label")) === "close game details"
        );
      if (closeDetailsButton) {
        closeDetailsButton.click();
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true
        }));
      }
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && gameDetailsOpen()) {
        await new Promise(resolve => setTimeout(resolve, PANEL_POLL_INTERVAL_MS));
      }
      if (gameDetailsOpen()) {
        throw new Error("A selected game panel is still open on the All Games page");
      }
    }
  },

  async waitForSearchInput() {
    const deadline = Date.now() + CATALOG_PAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (stopFlag) throw new Error("Stopped while waiting for the All Games page controls");
      const searchInput = document.querySelector("input.search-input");
      if (searchInput) return searchInput;
      await new Promise(resolve => setTimeout(resolve, PANEL_POLL_INTERVAL_MS));
    }
    throw new Error("The All Games route loaded, but its search input did not appear");
  },

  async clearSearchBeforeCatalog() {
    const searchValue = this.searchInput?.value || "";
    if (!searchValue.trim()) return;

    const previousSequence = appsResponseSequence;
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value"
    ).set;
    nativeInputValueSetter.call(this.searchInput, "");
    this.searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    this.searchInput.dispatchEvent(new Event("change", { bubbles: true }));
    this.searchInput.click();

    await this.waitForAppsResponse(previousSequence);
    this.searchInput = document.querySelector("input.search-input");
    const remainingSearchValue = this.searchInput?.value || "";
    if (remainingSearchValue.trim()) {
      throw new Error("Could not clear the game search before loading the full catalog");
    }
  },

  async run() {
    const inputTitles = gameTitles.slice();
    if (inputTitles.length === 0) return;

    console.log("[GFN] Preparing the All Games page and Epic catalog...");
    try {
      await this.ensureGamesGridRoute();
      this.searchInput = await this.waitForSearchInput();
      await this.clearSearchBeforeCatalog();
      await this.loadEpicCatalog();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      catalogErrors.push(message);
      for (const title of inputTitles) {
        needsReviewGames.push({ title, reason: "Catalog setup did not complete" });
      }
      console.error(`[GFN] ❌ ${message}`);
      return this.reportSummary();
    }

    this.classifyInputTitles(inputTitles);
    console.log(
      `[GFN] Loaded ${this.epicCatalog.length} Epic game(s); ${this.pendingTitles.length} input game(s) need to be added`
    );
    if (this.pendingTitles.length === 0) return this.reportSummary();
    await this.searchNext();
  },

  async searchNext() {
    if (stopFlag) return;

    if (this.pendingTitles.length === 0) {
      console.log("[GFN] ✅ All done.");
      return this.reportSummary();
    }

    const title = this.pendingTitles.shift();
    this.currentTitle = title;
    
    window.latestSearchResult = null;

    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    nativeInputValueSetter.call(this.searchInput, title);
    
    this.searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    this.searchInput.dispatchEvent(new Event("change", { bubbles: true }));
    this.searchInput.click();

    setTimeout(() => this.openFirstTile(title), SEARCH_DELAY_MS);
  },

  openFirstTile(title) {
    if (stopFlag) return;
    
    const searchTitle = normalizeTitle(title);
    
    const items = window.latestSearchResult || [];
    const cards = Array.from(document.querySelectorAll("gfn-game-tile"));
    
    let targetCard = null;
    let usedMatchTitle = null;

    if (items.length > 0) {
      const match = items.find(i => normalizeTitle(i.title) === searchTitle && isEpicGame(i));
      if (match) {
        const idx = items.indexOf(match);
        targetCard = cards[idx];
        usedMatchTitle = match.title;
      }
    }

    if (!targetCard) {
      for (let card of cards) {
        let domText = card.getAttribute('aria-label') || card.querySelector('img')?.alt || card.textContent || "";
        if (normalizeTitle(domText).includes(searchTitle)) {
          targetCard = card;
          usedMatchTitle = domText.trim();
          break;
        }
      }
    }

    if (!targetCard) {
      console.warn(`[GFN] ❌ Could not find a UI card matching "${title}"`);
      failedGames.push({ title, reason: "Catalog match was not visible in the search results" });
      return this.searchNext();
    }

    const clickTarget = targetCard.querySelector('img') || targetCard.querySelector('button, a') || targetCard;
    clickTarget.click();
    console.log(`[GFN] 📂 Opened tile for: "${usedMatchTitle || title}"`);
    
    this.clickEpicTagAndAdd();
  },

  async clickEpicTagAndAdd() {
    if (stopFlag) return;
    const title = this.currentTitle;

    console.log(`[GFN] ⏳ Waiting for game panel to load...`);
    
    let moreBtn = null;
    let epicChipEl = null;
    
    // 1. Wait for panel elements to physically render
    for (let i = 0; i < 20; i++) {
        if (stopFlag) return;
        
        const possibleElements = Array.from(document.querySelectorAll("[class*='chip'], button, a"));
        
        epicChipEl = possibleElements.find(c => /epic/i.test(c.textContent) && isVisible(c) && !c.classList.contains('more-actions-button'));
        
        moreBtn = document.querySelector("gfn-game-details-actions button.more-actions-button") || 
                  possibleElements.find(b => ["⋮", "MORE", "ACTIONS"].some(k => (b.innerText || b.textContent).toUpperCase().includes(k)) && isVisible(b));
        
        if (epicChipEl || moreBtn) break;
        await new Promise(r => setTimeout(r, PANEL_POLL_INTERVAL_MS));
    }

    if (!epicChipEl && !moreBtn) {
        console.error(`[GFN] ❌ Panel didn't open or couldn't find store controls for "${title}"`);
        failedGames.push({ title, reason: "Game panel did not expose store controls" });
        return this.searchNext();
    }

    // 2. Switch Store if needed
    if (epicChipEl) {
        console.log(`[GFN] ▶️ Found Epic chip. Ensuring it is selected...`);
        // get the actual chips inside the parent, in case it has multiple stores listed
        const actualChips = Array.from(epicChipEl.querySelectorAll('mat-chip'));
        // Find the one that actually says "Epic" to click else fallback to previous logic 
        const exactTarget = actualChips.find(c => /epic/i.test(c.textContent)) || epicChipEl;
        
        // Click the true target
        exactTarget.click();
        await new Promise(r => setTimeout(r, EPIC_CHIP_SWITCH_DELAY_MS)); 
    } else if (moreBtn) {
        console.warn(`[GFN] ⚠ Switching store via ⋮ menu...`);
        moreBtn.click();
        await new Promise(r => setTimeout(r, MENU_OPEN_DELAY_MS));
        
        let menus = Array.from(document.querySelectorAll("button, mat-mdc-menu-item, [role='menuitem'], span"));
        
        // Scenario A: "Epic" is immediately visible in the dropdown
        let epicOption = menus.find(b => /epic/i.test((b.innerText || b.textContent)) && isVisible(b));
        
        if (epicOption) {
             // Find the actual clickable parent if it grabbed a span
             const clickable = epicOption.closest('button, [role="menuitem"]') || epicOption;
             clickable.click();
             console.log(`[GFN] ▶️ Switched "${title}" to Epic Store directly`);
             await new Promise(r => setTimeout(r, STORE_SWITCH_SETTLE_DELAY_MS));
        } else {
             // Scenario B: We have to click "Change game store" first
             const changeItem = menus.find(b => /(change|switch).*(store|platform)/i.test((b.innerText || b.textContent)) && isVisible(b));
             
             if (changeItem) {
                 const clickableChange = changeItem.closest('button, [role="menuitem"]') || changeItem;
                 clickableChange.click();
                 await new Promise(r => setTimeout(r, MENU_OPEN_DELAY_MS));
                 
                 // Re-query the DOM for the new submenu
                 menus = Array.from(document.querySelectorAll("button, mat-mdc-menu-item, [role='menuitem'], span"));
                 epicOption = menus.find(b => /epic/i.test((b.innerText || b.textContent)) && isVisible(b));
                 
                 if (epicOption) {
                     const clickableEpic = epicOption.closest('button, [role="menuitem"]') || epicOption;
                     clickableEpic.click();
                     console.log(`[GFN] ▶️ Switched "${title}" to Epic Store via submenu`);
                     await new Promise(r => setTimeout(r, STORE_SWITCH_SETTLE_DELAY_MS));
                 } else {
                     console.error(`[GFN] ❌ Epic entry missing in sub-menu list`);
                     failedGames.push({ title, reason: "Epic store option was missing from the submenu" });
                     return this.searchNext();
                 }
             } else {
                 console.error(`[GFN] ❌ "Change game store" menu missing and Epic not found.`);
                 failedGames.push({ title, reason: "Store menu was missing and Epic was not available" });
                 return this.searchNext();
             }
        }
    }

    console.log(`[GFN] ⏳ Waiting for "MARK AS OWNED" button...`);
    let addBtn = null;
    
    // 3. Poll for the Add Button
    for(let i=0; i<20; i++){ 
        if (stopFlag) return;
        const elements = Array.from(document.querySelectorAll("button, gfn-button, a, [role='button']"));
        addBtn = elements.find(b => {
            if (!isVisible(b)) return false;
            const text = (b.innerText || b.textContent).toUpperCase().replace(/\s+/g, " ").trim();
            return ["MARK AS OWNED", "GET", "+ MARK AS OWNED", "ADD TO LIBRARY"].some(k => text.includes(k));
        });
        if (addBtn) break;
        await new Promise(r => setTimeout(r, PANEL_POLL_INTERVAL_MS));
    }

    if (!addBtn) {
        console.log(`[GFN] ℹ️ Button missing or already owned for "${title}".`);
        failedGames.push({ title, reason: "Add button was missing despite NOT_OWNED catalog status" });
        return this.searchNext();
    }

    if (addBtn.disabled || addBtn.classList.contains('disabled') || addBtn.getAttribute('aria-disabled') === 'true') {
        console.log(`[GFN] ⚠ Add button is disabled for "${title}" despite NOT_OWNED catalog status`);
        failedGames.push({ title, reason: "Add button was disabled despite NOT_OWNED catalog status" });
        return this.searchNext();
    }

    addBtn.click();
    console.log(`[GFN] 🟢 Clicked Add/Mark Owned for "${title}"`);

    const flowCompleted = await this.completePostOwnershipFlow(title);
    if (stopFlag) return;

    if (flowCompleted) {
      addedGames.push(title);
    } else {
      failedGames.push({ title, reason: "Ownership flow did not complete" });
    }
    
    setTimeout(() => this.searchNext(), POST_ACTION_NEXT_GAME_DELAY_MS);
  },

  async completePostOwnershipFlow(title) {
    const epicStoreButton = await this.waitForEpicStoreAfterSync(title);
    if (!epicStoreButton || stopFlag) return false;

    epicStoreButton.click();
    console.log(`[GFN] ▶️ Selected Epic Games Store for "${title}"`);

    const continueButton = await this.waitForStageFooterButton(
      "CONTINUE",
      title,
      POST_STORE_SELECTION_TIMEOUT_MS
    );
    if (!continueButton || stopFlag) return false;

    continueButton.click();
    console.log(`[GFN] ✅ Clicked Continue for "${title}"`);

    const doneButton = await this.waitForStageFooterButton(
      "DONE",
      title,
      POST_CONTINUE_DONE_TIMEOUT_MS
    );
    if (!doneButton || stopFlag) return false;

    doneButton.click();
    console.log(`[GFN] ✅ Confirmed game addition for "${title}"`);
    return true;
  },

  async waitForEpicStoreAfterSync(title) {
    console.log(`[GFN] ⏳ Waiting for GeForce NOW library sync...`);
    const deadline = Date.now() + POST_OWNERSHIP_SYNC_TIMEOUT_MS;

    while (Date.now() < deadline) {
      if (stopFlag) return false;

      const isSyncing = Array.from(document.querySelectorAll(".auto-resync-content__status"))
        .some(el => isVisible(el) && /syncing steam game library/i.test(el.textContent || ""));
      const epicStoreButton = Array.from(document.querySelectorAll('button.platform-option[aria-label]'))
        .find(button =>
          button.getAttribute("aria-label") === "Epic Games Store" &&
          isVisible(button) &&
          !button.disabled &&
          button.getAttribute("aria-disabled") !== "true"
        );

      if (epicStoreButton && !isSyncing) {
        console.log(`[GFN] ✅ Library sync completed; Epic Games Store is available for "${title}"`);
        return epicStoreButton;
      }

      await new Promise(r => setTimeout(r, PANEL_POLL_INTERVAL_MS));
    }

    console.warn(`[GFN] ❌ Timed out waiting for library sync and Epic Games Store for "${title}"`);
    return null;
  },

  async waitForStageFooterButton(expectedLabel, title, timeoutMs) {
    console.log(`[GFN] ⏳ Waiting for ${expectedLabel}...`);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (stopFlag) return null;

      const targetButton = Array.from(document.querySelectorAll(".stage-layout__footer button"))
        .find(button => {
          const label = button.querySelector(".button-label");
          return isVisible(button) &&
            label &&
            label.textContent.trim().toUpperCase() === expectedLabel &&
            !button.disabled &&
            button.getAttribute("aria-disabled") !== "true";
        });

      if (targetButton) return targetButton;
      await new Promise(r => setTimeout(r, PANEL_POLL_INTERVAL_MS));
    }

    console.warn(`[GFN] ❌ Timed out waiting for ${expectedLabel} for "${title}"`);
    return null;
  },

  reportSummary() {
    console.log("\n[GFN] Summary:");
    console.table({
      Added: addedGames.length,
      "Skipped: unavailable on GFN for Epic": unavailableGames.length,
      "Skipped: already marked": alreadyMarkedGames.length,
      "Needs review": needsReviewGames.length,
      Failed: failedGames.length,
      "Catalog errors": catalogErrors.length
    });

    const showDetails = (label, rows) => {
      if (rows.length === 0) return;
      console.groupCollapsed(`[GFN] ${label} (${rows.length})`);
      console.table(rows);
      console.groupEnd();
    };

    showDetails("Added", addedGames.map(title => ({ Game: title })));
    showDetails(
      "Skipped: unavailable on GFN for Epic",
      unavailableGames.map(title => ({ Game: title }))
    );
    showDetails(
      "Skipped: already marked",
      alreadyMarkedGames.map(title => ({ Game: title }))
    );
    showDetails("Needs review", needsReviewGames);
    showDetails("Failed", failedGames);
    showDetails("Catalog errors", catalogErrors.map(error => ({ Error: error })));
  }
};

gfn.run().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  catalogErrors.push(message);
  console.error(`[GFN] ❌ Unhandled run error: ${message}`);
  gfn.reportSummary();
});
