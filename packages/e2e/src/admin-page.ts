import assert from "node:assert/strict";
import type { Locator, Page } from "playwright-core";
import { until } from "../../../bench/spike/runtime.mjs";
import type { AdminRequest, AdminSession } from "./admin-browser.js";

export const ADMIN_REFRESH_MS = 15_000;

/** Ant Design inserts a space between two-character Chinese button labels. */
export function spaced(text: string) {
  return new RegExp(
    text
      .split("")
      .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s*"),
  );
}

export const NAV_TARGETS = {
  overview: { label: "概览", path: "/admin-next/overview", marker: "连接数" },
  rooms: {
    label: "房间管理",
    path: "/admin-next/rooms",
    marker: "包含已过期",
  },
  events: {
    label: "运行事件",
    path: "/admin-next/events",
    marker: "含系统事件",
  },
  audit: {
    label: "审计日志",
    path: "/admin-next/audit-logs",
    marker: "操作人",
  },
  config: {
    label: "配置摘要",
    path: "/admin-next/config",
    marker: "实例与持久化",
  },
  announcement: {
    label: "公告",
    path: "/admin-next/announcement",
    marker: "当前公告",
  },
} as const;

export type NavKey = keyof typeof NAV_TARGETS;

export function isAdminRequest(
  request: AdminRequest,
  method: string,
  path: string,
): boolean {
  return request.method === method && request.path === path;
}

export class AdminPage {
  constructor(readonly session: AdminSession) {}
  get page(): Page {
    return this.session.page;
  }
  get requests(): AdminRequest[] {
    return this.session.requests;
  }

  path() {
    return new URL(this.page.url()).pathname;
  }
  search() {
    return Object.fromEntries(new URL(this.page.url()).searchParams);
  }
  async waitPath(path: string, timeout = 6000) {
    await until(() => this.path() === path, "admin path " + path, timeout);
  }
  async visible(text: string, timeout = 6000) {
    await until(
      () =>
        this.page
          .getByText(text, { exact: true })
          .first()
          .isVisible()
          .catch(() => false),
      "visible text " + text,
      timeout,
    );
    return true;
  }
  async isVisible(text: string) {
    return this.page
      .getByText(text, { exact: true })
      .first()
      .isVisible()
      .catch(() => false);
  }
  async waitGone(text: string, timeout = 6000) {
    await until(
      async () => !(await this.isVisible(text)),
      "hidden text " + text,
      timeout,
    );
    return true;
  }
  headerTitle(): Locator {
    return this.page.locator(".admin-layout__header h4").first();
  }
  async title() {
    return (await this.headerTitle().textContent())?.trim() ?? "";
  }
  menuItem(label: string): Locator {
    return this.page
      .locator(".admin-layout .ant-menu-item")
      .filter({ hasText: label })
      .first();
  }
  selectedMenu(): Locator {
    return this.page.locator(".admin-layout .ant-menu-item-selected");
  }
  async selectedMenuLabels() {
    return (await this.selectedMenu().allTextContents())
      .map((text) => text.trim())
      .filter(Boolean);
  }
  async openAdmin() {
    await this.session.open();
  }
  async waitLoginPage() {
    await this.waitPath("/admin-next/login");
    await until(
      () =>
        this.page
          .locator('input[autocomplete="username"]')
          .isVisible()
          .catch(() => false),
      "login form",
    );
  }
  async fillLogin(username: string, password: string) {
    await this.page.locator('input[autocomplete="username"]').fill(username);
    await this.page
      .locator('input[autocomplete="current-password"]')
      .fill(password);
  }
  async submitLogin() {
    await this.page
      .locator("button.ant-btn-primary")
      .filter({ hasText: spaced("登录") })
      .click();
  }
  async login(username: string, password: string) {
    await this.waitLoginPage();
    await this.fillLogin(username, password);
    await this.submitLogin();
    await this.waitPath("/admin-next/overview");
    await this.visible("连接数");
  }
  async loginFailure(username: string, password: string) {
    await this.waitLoginPage();
    await this.fillLogin(username, password);
    await this.submitLogin();
    await this.visible("用户名或密码错误。");
    assert.equal(this.path(), "/admin-next/login");
  }
  async logout() {
    await this.page
      .locator(".admin-layout__header button.ant-btn")
      .filter({ hasText: spaced("退出") })
      .click();
    await this.waitLoginPage();
  }
  async authError() {
    const title = this.page.getByText("管理员身份校验失败", { exact: true });
    const button = this.retryButton();
    return {
      title: await title.isVisible().catch(() => false),
      subtitle:
        (
          await this.page.locator(".ant-result-subtitle").textContent()
        )?.trim() ?? "",
      retry: await button.isVisible().catch(() => false),
    };
  }
  retryButton(): Locator {
    return this.page
      .locator("button.ant-btn")
      .filter({ hasText: spaced("重试") })
      .first();
  }
  refreshButton(): Locator {
    return this.page
      .locator("button.ant-btn")
      .filter({ hasText: spaced("刷新") })
      .first();
  }
  async clickMenu(key: NavKey) {
    const target = NAV_TARGETS[key];
    await this.menuItem(target.label).click();
  }
  async waitNav(key: NavKey) {
    const target = NAV_TARGETS[key];
    await this.waitPath(target.path);
    await until(
      async () => (await this.title()) === target.label,
      "header title " + target.label,
    );
    await this.visible(target.marker);
    const selected = await this.selectedMenuLabels();
    assert.equal(selected.length, 1, "expected one selected menu item");
    assert.equal(selected[0], target.label);
  }
  async autoRefreshOn(): Promise<boolean> {
    const switcher = this.page.locator(".ant-switch").first();
    return (await switcher.getAttribute("aria-checked")) === "true";
  }
  async autoRefreshSwitch(): Promise<Locator> {
    return this.page.locator(".ant-switch").first();
  }
  async toggleAutoRefresh() {
    await this.page.locator(".ant-switch").first().click();
  }
  async waitAutoRefresh(on: boolean) {
    await until(
      async () => (await this.autoRefreshOn()) === on,
      "auto refresh " + (on ? "on" : "off"),
    );
    const text = await this.page
      .locator(".ant-switch")
      .first()
      .innerText()
      .catch(() => "");
    if (!on) assert.match(text, /已关/);
  }
  async errorAlert(title: string) {
    return until(
      () =>
        this.page
          .locator(".ant-alert")
          .filter({ hasText: title })
          .first()
          .isVisible()
          .catch(() => false),
      "error alert " + title,
      8000,
    );
  }
  async retryAfterError(title: string) {
    await this.errorAlert(title);
    const alert = this.page.locator(".ant-alert").filter({ hasText: title });
    await alert
      .locator("button.ant-btn")
      .filter({ hasText: spaced("重试") })
      .click();
  }
  async tableByHeaders(...headers: string[]): Promise<Locator> {
    let locator = this.page.locator(".ant-table-wrapper");
    for (const header of headers)
      locator = locator.filter({
        has: this.page.locator(".ant-table-thead th", { hasText: header }),
      });
    return locator.first();
  }
  async rowTexts(table: Locator): Promise<string[][]> {
    return table
      .locator(".ant-table-tbody tr.ant-table-row")
      .evaluateAll((rows) =>
        rows.map((row) =>
          Array.from(row.querySelectorAll("td")).map((cell) => {
            const element = cell as HTMLElement;
            return (
              element.innerText.trim() || (element.textContent ?? "").trim()
            );
          }),
        ),
      );
  }
  async rowKeys(table: Locator) {
    return table
      .locator(".ant-table-tbody tr.ant-table-row")
      .evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-row-key") ?? ""),
      );
  }
  /** Activates an already-visible control that a modal mask would intercept. */
  async activate(locator: Locator) {
    await locator.evaluate((element) => (element as HTMLElement).click());
  }
  roomsTable(): Promise<Locator> {
    return this.tableByHeaders("共享视频");
  }
  async drawerVisible() {
    return (await this.page.locator(".ant-drawer-open").count()) > 0;
  }
  async waitDrawer(open: boolean, timeout = 6000) {
    await until(
      async () => (await this.drawerVisible()) === open,
      "drawer " + (open ? "open" : "closed"),
      timeout,
    );
    return true;
  }
  async clickRoomDetail(index = 0) {
    const table = await this.roomsTable();
    await table
      .locator(".ant-table-tbody tr.ant-table-row")
      .nth(index)
      .locator("button.ant-btn")
      .filter({ hasText: spaced("详情") })
      .click();
  }
  async clickDrawerClose() {
    await this.page.locator(".ant-drawer-close").click();
  }
  async roomsKeyword(text: string) {
    const input = this.page.getByPlaceholder(
      "房间号 / 成员 / 视频标题 / URL，空格分隔多关键字",
    );
    await input.fill(text);
    await until(
      async () => (await input.inputValue()) === text,
      "rooms keyword input",
    );
    // Let the controlled input's React state commit before submitting it.
    await this.page.waitForTimeout(100);
    const button = this.page.locator(".rooms-filter .ant-input-search-button");
    if (await button.count()) await button.first().click();
    else await input.press("Enter");
  }
  async roomsStatus(label: string) {
    await this.page
      .locator(".ant-segmented-item")
      .filter({ hasText: new RegExp("^" + label + "$") })
      .click();
  }
  async roomsIncludeExpired() {
    await this.page
      .locator(".ant-checkbox-wrapper")
      .filter({ hasText: "包含已过期" })
      .click();
  }
  async roomsIncludeExpiredChecked() {
    return this.page
      .locator(".ant-checkbox-wrapper")
      .filter({ hasText: "包含已过期" })
      .locator("input")
      .isChecked();
  }
  async clickPaginationPage(page: number) {
    await this.page.locator(".ant-pagination-item-" + page).click();
  }
  async activePage() {
    return (
      (await this.page
        .locator(".ant-pagination-item-active")
        .first()
        .innerText()) || ""
    ).trim();
  }
  async choosePageSize(text: string) {
    await this.page
      .locator(".ant-pagination-options .ant-select")
      .first()
      .click();
    await this.page
      .locator(".ant-select-dropdown .ant-select-item-option")
      .filter({ hasText: text })
      .first()
      .click();
  }
  async pageSizeText() {
    const content = this.page
      .locator(".ant-pagination-options .ant-select-content")
      .first();
    return (
      (await content.getAttribute("title")) ?? (await content.innerText())
    ).trim();
  }
  async clickRoomsSort(title: string) {
    const table = await this.roomsTable();
    await table
      .locator(".ant-table-thead th")
      .filter({ hasText: title })
      .first()
      .click();
  }
  async roomsSortIndicator(title: string) {
    const table = await this.roomsTable();
    const header = table
      .locator(".ant-table-thead th")
      .filter({ hasText: title })
      .first();
    return {
      cls: (await header.getAttribute("class")) ?? "",
      aria: await header.getAttribute("aria-sort"),
    };
  }
  eventsTable(): Promise<Locator> {
    return this.tableByHeaders("事件", "详情");
  }
  auditTable(): Promise<Locator> {
    return this.tableByHeaders("操作人", "动作", "请求");
  }
  queryButton(): Locator {
    return this.page
      .locator("button.ant-btn")
      .filter({ hasText: spaced("查询") })
      .first();
  }
  async fillFilter(placeholder: string, value: string) {
    const input = this.page.getByPlaceholder(placeholder, { exact: true });
    await input.fill(value);
    await until(
      async () => (await input.inputValue()) === value,
      "filter input " + placeholder,
    );
    // Let the controlled draft state commit before the query is submitted.
    await this.page.waitForTimeout(100);
    return input;
  }
  async submitFilters() {
    await this.queryButton().click();
  }
  async setRangeText(fromText: string, toText: string) {
    const inputs = this.page.locator(".ant-picker-range input");
    await inputs.nth(0).click();
    await inputs.nth(0).fill(fromText);
    await inputs.nth(0).press("Enter");
    await this.page.waitForTimeout(250);
    await inputs.nth(1).click();
    await inputs.nth(1).fill(toText);
    await inputs.nth(1).press("Enter");
    await this.page.waitForTimeout(250);
  }
  async rangeValues() {
    return this.page
      .locator(".ant-picker-range input")
      .evaluateAll((inputs) =>
        inputs.map((input) => (input as HTMLInputElement).value),
      );
  }
  checkboxWrapper(text: string): Locator {
    return this.page
      .locator(".ant-checkbox-wrapper")
      .filter({ hasText: text })
      .first();
  }
  async checkboxChecked(text: string) {
    return this.checkboxWrapper(text).locator("input").isChecked();
  }
  modalTitle(title: string): Locator {
    return this.page.locator(".ant-modal").filter({ hasText: title }).first();
  }
  async modalVisible(title: string) {
    return this.modalTitle(title)
      .isVisible()
      .catch(() => false);
  }
  async closeModal(title: string) {
    await this.modalTitle(title).locator(".ant-modal-close").click();
    await until(
      async () => !(await this.modalVisible(title)),
      "modal closed " + title,
    );
    return true;
  }
  async selectByCurrentText(currentText: string, optionText: string) {
    const select = this.page
      .locator(".ant-select")
      .filter({ hasText: currentText })
      .first();
    await select.click();
    await this.page
      .locator(".ant-select-dropdown .ant-select-item-option")
      .filter({ hasText: optionText })
      .first()
      .click();
  }
  async selectText(currentText: string) {
    return (
      await this.page
        .locator(".ant-select")
        .filter({ hasText: currentText })
        .first()
        .innerText()
    ).trim();
  }
}
