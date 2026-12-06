const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const puppeteer = require('puppeteer-core');

async function main() {
  const executablePath = process.env.ECHOTRACE_CHROME_PATH;
  if (!executablePath) throw new Error('Set ECHOTRACE_CHROME_PATH to a local Chrome binary.');
  const browser = await puppeteer.launch({ executablePath, headless: true, pipe: true });
  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => /^(file|data):/.test(request.url()) ? request.continue() : request.abort());
    const landingUrl = pathToFileURL(path.resolve(__dirname, '../frontend/index.html')).href;
    for (const viewport of [{ width: 320, height: 720 }, { width: 1440, height: 900 }]) {
      await page.setViewport(viewport);
      await page.goto(landingUrl);
      const landing = await page.$eval('#view-landing', element => {
        const title = element.querySelector('h1');
        const copy = getComputedStyle(title.nextElementSibling);
        return { width: title.clientWidth, scrollWidth: title.scrollWidth,
          color: copy.color, size: parseFloat(copy.fontSize) };
      });
      assert(landing.width > 0 && landing.scrollWidth <= landing.width);
      const channels = landing.color.match(/\d+/g).map(Number);
      assert(channels.length >= 3 && channels[0] >= 120 && channels[1] >= 185 && channels[2] >= 195);
      assert(landing.size >= 16);

      const history = await page.evaluate(() => {
        document.getElementById('view-dashboard').classList.remove('hidden');
        populateHistoryTable([{
          id: 42, product_title: 'Review Fixture', platform: 'shopee', scan_date: '2026-11-01T01:00:00Z',
          trust_score: 75, fake_count: 1, genuine_count: 2, uncertain_count: 1, scan_status: 'completed',
        }]);
        return ['history-table-body', 'history-mobile-cards'].map(id => {
          const element = document.getElementById(id);
          return { text: element.textContent, view: element.querySelector('button').getAttribute('onclick') };
        });
      });
      for (const row of history) {
        assert.match(row.text, /Review Fixture/);
        assert.match(row.text, /Completed/);
        assert.match(row.text, /75/);
        assert.match(row.text, /\b4\b/);
        assert.match(row.view, /openDashboardFullReport\('42'\)/);
      }
      console.log(`${viewport.width}px landing readability and scan history render passed.`);
    }
    const historyStates = await page.evaluate(async () => {
      EchoTraceAuth.ready = async () => {};
      EchoTraceAuth.isAuthenticated = () => true;
      EchoTraceAuth.getUser = () => ({ id: 10, username: 'fixture' });
      EchoTraceAPI.get = async () => { throw new Error('fixture network failure'); };
      await loadDashboardData();
      const table = document.getElementById('history-table-body');
      const mobile = document.getElementById('history-mobile-cards');
      const error = [table.textContent, mobile.textContent];
      const retry = table.querySelector('button').textContent;
      EchoTraceAPI.get = async () => ({ success: true, history: [] });
      await loadDashboardData();
      return { error, retry, empty: [table.textContent, mobile.textContent] };
    });
    historyStates.error.forEach(text => assert.match(text, /Unable to load scan history/));
    historyStates.empty.forEach(text => assert.match(text, /No audit history yet/));
    assert.equal(historyStates.retry, 'Retry');
    console.log('Scan history error, retry action and empty state passed.');

    const runtimeErrors = [];
    page.on('pageerror', error => runtimeErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') runtimeErrors.push(message.text()); });
    await page.evaluate(() => {
      const fixtureScans = [
        { id: 101, product_title: 'Suspicious Item', platform: 'shopee', scan_date: '2026-11-01T01:00:00Z', trust_score: 42, fake_count: 3, genuine_count: 0, uncertain_count: 1, scan_status: 'completed' },
        { id: 102, product_title: 'Likely Genuine Item', platform: 'lazada', scan_date: '2026-11-02T01:00:00Z', trust_score: 91, fake_count: 0, genuine_count: 4, uncertain_count: 0, scan_status: 'completed' },
        { id: 103, product_title: 'Mixed Item', platform: 'amazon', scan_date: '2026-11-03T01:00:00Z', trust_score: 67, fake_count: 1, genuine_count: 2, uncertain_count: 1, scan_status: 'completed' }
      ];
      allScans = fixtureScans;
      populateHistoryTable(getDisplayedHistoryScans());
      document.getElementById('view-dashboard').classList.remove('hidden');
      document.getElementById('stat-scans').textContent = '3';
      document.getElementById('stat-fakes').textContent = '4';
      document.getElementById('stat-genuines').textContent = '6';
      document.getElementById('stat-accuracy').textContent = '88.00%';
      EchoTraceAuth.isAuthenticated = () => true;
      EchoTraceAuth.isAdmin = () => true;
      window.__dashboardReportLoads = 0;
      window.__dashboardTableLoads = 0;
      EchoTraceAPI.get = async route => {
        if (route.startsWith('scan/report&scan_id=')) {
          window.__openedDashboardReport = route;
          return { success: true, report: { scan_id: 103, trust_score: 75, fake_count: 1, genuine_count: 2 }, reviews: [] };
        }
        if (route.startsWith('admin/scan-analytics')) {
          window.__dashboardReportLoads++;
          return { success: true, summary: {}, activity_trend: [], distribution: [], products: [], trust_trend: [] };
        }
        if (route.startsWith('admin/scan-reports')) {
          window.__dashboardTableLoads++;
          return { success: true, reports: [], pagination: { page: 1, total_pages: 1, total_records: 0, limit: 20 } };
        }
        throw new Error(`Unexpected admin test request: ${route}`);
      };
    });

    await page.click('[data-dashboard-stat="fake"]');
    let state = await page.evaluate(() => ({ filter: dashboardHistoryFilter, rows: document.getElementById('history-table-body').textContent }));
    assert.equal(state.filter, 'fake');
    assert.match(state.rows, /Suspicious Item/);
    assert.match(state.rows, /Mixed Item/);
    assert.doesNotMatch(state.rows, /Likely Genuine Item/);

    await page.focus('[data-dashboard-stat="genuine"]');
    await page.keyboard.press('Enter');
    state = await page.evaluate(() => ({ filter: dashboardHistoryFilter, rows: document.getElementById('history-table-body').textContent }));
    assert.equal(state.filter, 'genuine');
    assert.match(state.rows, /Likely Genuine Item/);
    assert.match(state.rows, /Mixed Item/);
    assert.doesNotMatch(state.rows, /Suspicious Item/);

    await page.click('[data-dashboard-stat="all"]');
    await page.click('[data-dashboard-stat="accuracy"]');
    state = await page.evaluate(() => ({ filter: dashboardHistoryFilter, rows: document.getElementById('history-table-body').textContent,
      values: ['stat-scans', 'stat-fakes', 'stat-genuines', 'stat-accuracy'].map(id => document.getElementById(id).textContent) }));
    assert.equal(state.filter, 'all');
    assert.match(state.rows, /Suspicious Item/);
    assert.match(state.rows, /Likely Genuine Item/);
    assert.deepEqual(state.values, ['3', '4', '6', '88.00%']);
    console.log('User statistic card click/keyboard activation, history filters, and displayed values passed.');

    await page.evaluate(() => {
      document.getElementById('view-admin').classList.remove('hidden');
      switchAdminTab('dashboard');
    });
    const adminCards = await page.$$('[data-admin-dashboard-stat]');
    assert.equal(adminCards.length, 8, 'All eight admin dashboard statistics are interactive');
    for (const [index, card] of adminCards.entries()) {
      const before = await page.evaluate(() => window.__dashboardReportLoads);
      if (index === 0) await card.click();
      else await card.evaluate(element => element.click());
      assert.equal(await page.evaluate(() => window.__dashboardReportLoads), before + 1,
        `One report load per admin statistic activation (${await card.evaluate(element => element.dataset.adminDashboardStat)})`);
      const visible = await page.$eval('#admin-tab-reports', panel => !panel.classList.contains('hidden'));
      assert.equal(visible, true, 'Admin dashboard statistic opens Reports');
      await page.evaluate(() => switchAdminTab('dashboard'));
    }
    await page.focus('[data-admin-dashboard-stat="scans"]');
    const beforeKeyboardAdmin = await page.evaluate(() => window.__dashboardReportLoads);
    await page.keyboard.press('Space');
    assert.equal(await page.evaluate(() => window.__dashboardReportLoads), beforeKeyboardAdmin + 1, 'One report load per keyboard activation');
    assert.equal(await page.$eval('#admin-tab-reports', panel => !panel.classList.contains('hidden')), true);

    const reportCards = await page.$$('[data-admin-report-stat]');
    assert.equal(reportCards.length, 8, 'All eight Reports summary statistics are interactive');
    for (const [index, card] of reportCards.entries()) {
      const before = await page.evaluate(() => window.__dashboardReportLoads);
      if (index === 0) await card.click();
      else await card.evaluate(element => element.click());
      assert.equal(await page.evaluate(() => window.__dashboardReportLoads), before + 1,
        `One report load per Reports statistic activation (${await card.evaluate(element => element.dataset.adminReportStat)})`);
      assert.equal(await page.$eval('#admin-tab-reports', panel => !panel.classList.contains('hidden')), true);
    }
    await page.focus('[data-admin-report-stat="reviews"]');
    const beforeKeyboardReport = await page.evaluate(() => window.__dashboardReportLoads);
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.__dashboardReportLoads), beforeKeyboardReport + 1, 'One report load per Reports keyboard activation');

    const reportButton = await page.$('#history-table-body tr:nth-child(3) button');
    assert.ok(reportButton, 'Rendered scan history retains its View Report action');
    await page.click('#history-table-body tr:nth-child(3) button');
    assert.match(await page.evaluate(() => window.__openedDashboardReport), /scan\/report&scan_id=103/);
    await page.evaluate(() => closeResultsModal());
    await page.click('#history-table-body [data-delete-scan-id="103"]');
    assert.equal(await page.$eval('#history-delete-modal', modal => !modal.classList.contains('hidden')),
      true, 'Delete opens the existing confirmation modal without deleting a record');
    await page.evaluate(() => closeHistoryDeleteModal());

    await page.evaluate(() => document.getElementById('view-admin').classList.remove('hidden'));
    await page.click('#tab-users-btn');
    assert.equal(await page.$eval('#admin-tab-users', panel => !panel.classList.contains('hidden')), true);
    await page.click('#tab-dashboard-btn');
    assert.equal(await page.$eval('#admin-tab-dashboard', panel => !panel.classList.contains('hidden')), true);
    assert.deepEqual(runtimeErrors, [], `Dashboard interactions produced no browser errors: ${runtimeErrors.join('; ')}`);
    console.log('Admin statistic cards, existing tabs, scan View/Delete actions, and browser error checks passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
