const PAGE_SIZE = 10;
const TYPING_DELAY = 150;
const TITLE_WEIGHT = 5;

const panel = document.getElementById('site-search');
const input = panel.querySelector('.search-input');
const filters = panel.querySelector('[data-search-filters]');
const status = panel.querySelector('[data-search-status]');
const list = panel.querySelector('[data-search-results]');
const more = panel.querySelector('[data-search-more]');
const template = panel.querySelector('[data-search-result]');

let pagefind;
let ready;
let matches = [];
let latestSearch = 0;

export function open() {
  input.focus();
  ready = ready || setUp();
  return ready.catch((error) => {
    ready = undefined;
    throw error;
  });
}

async function setUp() {
  pagefind = await import('/pagefind/pagefind.js');
  await pagefind.options({
    noWorker: true,
    ranking: { metaWeights: { title: TITLE_WEIGHT, label: TITLE_WEIGHT, aliases: TITLE_WEIGHT } },
  });
  await search();
  filters.hidden = false;
  input.addEventListener('input', () => update(TYPING_DELAY));
  input.addEventListener('keydown', async (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    await update();
    focusResult(0);
  });
  filters.addEventListener('change', () => update());
  more.addEventListener('click', async () => {
    const shown = list.children.length;
    await showMore(latestSearch);
    focusResult(shown);
  });
}

async function update(delay = 0) {
  try {
    await search(delay);
  } catch {
    status.textContent = "Search couldn't load.";
  }
}

async function search(delay = 0) {
  const id = ++latestSearch;
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  if (id !== latestSearch) return;

  const term = input.value.trim();
  const category = filters.querySelector(':checked').value;
  const found = term || category ? await findPages(term, category) : null;
  if (id !== latestSearch) return;

  matches = found || [];
  list.replaceChildren();
  status.textContent = found ? countText(found.length) : '';
  panel.querySelector('.search-body').scrollTop = 0;
  await showMore(id);
}

async function findPages(term, category) {
  const { results } = await pagefind.search(term || null, {
    filters: category ? { category } : {},
    sort: term ? undefined : { title: 'asc' },
  });
  return results;
}

function countText(count) {
  if (count === 0) return 'No results';
  return count === 1 ? '1 result' : `${count} results`;
}

async function showMore(id) {
  const shown = list.children.length;
  const next = matches.slice(shown, shown + PAGE_SIZE);
  const pages = await Promise.all(next.map((match) => match.data()));
  if (id !== latestSearch || shown !== list.children.length) return;
  list.append(...pages.map(resultItem));
  more.hidden = list.children.length >= matches.length;
}

function resultItem(page) {
  const item = template.content.cloneNode(true);
  const { title, section, description } = page.meta;
  const { category = [], thumbnail = [] } = page.filters;

  item.querySelector('a').href = page.url.replace(/\.html$/, '');
  item.querySelector('.search-result-title').textContent = title;
  item.querySelector('.search-result-section').textContent = section || '';
  const text = item.querySelector('.search-result-text');
  if (category.includes('pages')) text.innerHTML = page.excerpt;
  else text.textContent = description || '';
  const image = item.querySelector('.search-result-image');
  if (thumbnail.length) image.src = thumbnail[0];
  else image.remove();
  return item;
}

function focusResult(index) {
  const item = list.children[index];
  if (item) item.querySelector('a').focus();
}
