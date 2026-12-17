import { activeCountLabel, brand, escape, heading, menuStrip, navItem, plus, primary, quiet } from './ui.js';

export const publicCardMarkup = (title, content = '') => `<header class="mx-auto flex max-w-6xl items-center px-5 py-6 sm:px-8 sm:py-8">${brand}</header>
    <main id="main-content" tabindex="-1" class="mx-auto mt-6 mb-14 grid
      w-[calc(100%-2rem)] max-w-[38rem] gap-4 rounded-2xl border border-line bg-linear-to-br from-paper to-parchment/50 px-5 py-8 leading-relaxed shadow-sheet sm:mt-12 sm:px-10 sm:py-11">
      ${heading(title)}
      ${content}
    </main>`;

export const dashboardMarkup = ({
    owner = false, showingOwner = false, showingAddresses = false, identity = '', lists = [], selected = '',
    limit = 93, preview = false, content = ''
} = {}) => `<header class="col-span-full flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-line bg-header px-4 py-3 sm:px-[max(2rem,calc((100%_-_76rem)/2))] sm:py-5">
      ${brand}
      <nav class="min-w-0 max-w-full" aria-label="Administration">
        <ul class="flex flex-wrap items-center gap-1 sm:gap-3">
          ${owner ? `<li><a class="${navItem}" href="/#owner/lists"${showingOwner ? ' aria-current="page"' : ''}>Owner</a></li>` : ''}
          ${owner ? `<li><a class="${navItem}" href="/#addresses"${showingAddresses ? ' aria-current="page"' : ''}>System Settings</a></li>` : ''}
          <li class="flex min-w-0 max-w-full items-center gap-1 sm:gap-3">
            <button class="${quiet} shrink-0 whitespace-nowrap" type="button" id="command-logout">Sign out</button>
          </li>
        </ul>
      </nav>
    </header>
    <nav aria-labelledby="list-navigation-title" class="mx-4 min-w-0 border-b border-line pb-4 sm:mx-8 lg:col-start-2 lg:row-start-2 lg:mx-0 lg:border-r lg:border-b-0 lg:pr-5">
      <header class="flex items-center justify-between gap-3 lg:grid lg:justify-stretch">
        <p id="list-navigation-title" class="px-2 text-sm font-semibold text-ink">Mailing lists</p>
        <button class="${primary} ms-1" type="button" id="command-new-list">${plus} New list</button>
      </header>
      <ul id="list-navigation" role="list" class="${menuStrip} mt-2 lg:grid lg:h-auto lg:gap-1 lg:overflow-visible lg:whitespace-normal lg:[&>li]:min-w-0">
        ${lists.map(({ id = '', name = '', active_confirmed: confirmed = 0 } = {}) => `<li class="max-w-full">
          <a class="${navItem} justify-between" href="/#${escape(id)}"${selected === id ? ' aria-current="page"' : ''}>
            <span class="min-w-0 truncate lg:overflow-visible lg:whitespace-normal lg:wrap-break-word">${escape(name)}</span>
            <span class="shrink-0 text-xs tabular-nums" aria-hidden="true">${activeCountLabel(confirmed, limit)}</span>
          </a></li>`).join('')}</ul>
      ${identity ? `<span class="font-semibold text-xs leading-snug wrap-anywhere text-ink px-2">Signed in as ${escape(identity)}</span>` : ''}
      ${preview ? '<p class="px-2 text-xs font-medium text-slate lg:mt-3">Mail preview is on</p>' : ''}
    </nav>
    <main id="main-content" tabindex="-1" class="mx-4 min-w-0 sm:mx-8 lg:col-start-4 lg:row-start-2 lg:mx-0${showingAddresses || (!showingOwner && !selected) ? ' pt-16' : ''}">
      ${content}
    </main>`;
