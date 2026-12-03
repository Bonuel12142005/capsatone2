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
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
