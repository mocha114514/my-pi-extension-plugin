/* Client script for /m-export transcript pages. Labels arrive through window.MPEP. */
(function () {
	'use strict';

	var L = window.MPEP || {};
	var transcript = document.getElementById('transcript');
	var searchInput = document.getElementById('q');
	var matchesLabel = document.getElementById('matches');
	var hiddenToggle = document.getElementById('toggle-hidden');
	var showHiddenMessages = false;
	var autoOpened = new Set();
	var manualFolds = new Set();

	function text(key, fallback) {
		return L[key] || fallback;
	}

	function escapeHtml(value) {
		return String(value)
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	// ── markdown ─────────────────────────────────────────────────────────────
	function safeUrl(href) {
		// Normalize before checking the scheme so controls cannot disguise it.
		var value = String(href || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
		var scheme = value.match(/^([a-z][a-z0-9+.-]*):/i);
		if (scheme && !/^(https?|mailto|tel|ftp)$/i.test(scheme[1])) return null;
		return value;
	}

	// Marked renders synchronously. Only the language travels with deferred code;
	// the escaped DOM text is already the source for both search and copy.
	var deferHighlight = false;
	var pendingCode = new WeakMap();

	function highlight(code, lang) {
		try {
			return lang && hljs.getLanguage(lang)
				? hljs.highlight(code, { language: lang }).value
				: hljs.highlightAuto(code).value;
		} catch (error) {
			return escapeHtml(code);
		}
	}

	// Only a fold's direct body is hidden. Its heading and final answer may
	// still be visible, even inside a transcript containing nested folds.
	function hiddenBy(element) {
		for (var node = element.parentElement; node && node !== transcript; node = node.parentElement) {
			if (node.hidden) return node;
			if (!node.classList.contains('body')) continue;
			var fold = node.parentElement;
			if (fold.hasAttribute('data-fold') && fold.getAttribute('data-open') === '0') return fold;
		}
		return null;
	}

	function enqueueCode(owner, code) {
		if (!pendingCode.has(owner)) pendingCode.set(owner, []);
		pendingCode.get(owner).push(code);
	}

	// Drain only newly exposed owners. An outer fold or a filtered block may
	// still hide the code; in that case it takes over the pending work.
	function highlightRevealed(owners, markStart) {
		var remark = false;
		owners.forEach(function (owner) {
			var codes = pendingCode.get(owner);
			if (!codes) return;
			pendingCode.delete(owner);
			codes.forEach(function (code) {
				var blocker = hiddenBy(code);
				if (blocker) return enqueueCode(blocker, code);
				// A token boundary can split one search mark into several. Restore
				// plain text first and let search allocate its original budget again.
				if (!remark && marks.length > markStart && code.querySelector('mark')) {
					clearMarks(markStart);
					remark = true;
				}
				var lang = code.getAttribute('data-lang');
				code.removeAttribute('data-lang');
				code.innerHTML = highlight(code.textContent, lang);
			});
		});
		return remark;
	}

	function setupMarkdown() {
		if (!window.marked) return;
		marked.use({
			breaks: true,
			gfm: true,
			tokenizer: {
				// Tool output and transcripts are data, not markup: show raw HTML verbatim.
				html: function () { return undefined; },
				tag: function () { return undefined; },
				// The standalone viewer ships the same CJK emphasis tokenizer as Pi's export.
				...(typeof window.markedCjkFriendly === 'function'
					? { emStrong: window.markedCjkFriendly().tokenizer.emStrong }
					: {})
			},
			renderer: {
				link: function (token) {
					var href = safeUrl(token.href);
					if (href === null) return this.parser.parseInline(token.tokens);
					var out = '<a href="' + escapeHtml(href) + '" target="_blank" rel="noreferrer"';
					if (token.title) out += ' title="' + escapeHtml(token.title) + '"';
					return out + '>' + this.parser.parseInline(token.tokens) + '</a>';
				},
				image: function (token) {
					var href = safeUrl(token.href);
					if (href === null) return escapeHtml(token.text || '');
					var out = '<img src="' + escapeHtml(href) + '" alt="' + escapeHtml(token.text || '') + '" loading="lazy"';
					if (token.title) out += ' title="' + escapeHtml(token.title) + '"';
					return out + '>';
				},
				code: function (token) {
					var code = token.text || '';
					var lang = token.lang || '';
					if (deferHighlight) {
						return '<pre><code class="hljs" data-lang="' + escapeHtml(lang) + '">' + escapeHtml(code) + '</code></pre>';
					}
					var body = window.hljs ? highlight(code, lang) : escapeHtml(code);
					return '<pre><code class="hljs">' + body + '</code></pre>';
				}
			}
		});
	}

	function renderMarkdown() {
		transcript.querySelectorAll('[data-md]').forEach(function (node) {
			if (node.dataset.rendered === '1') return;
			var source = node.textContent || '';
			var owner = window.marked && window.hljs && hiddenBy(node);
			deferHighlight = !!owner;
			try {
				node.innerHTML = window.marked ? marked.parse(source) : escapeHtml(source).replace(/\n/g, '<br>');
			} catch (error) {
				node.textContent = source;
			}
			deferHighlight = false;
			if (owner) {
				node.querySelectorAll('code[data-lang]').forEach(function (code) { enqueueCode(owner, code); });
			}
			node.dataset.rendered = '1';
		});
	}

	function addCopyButtons() {
		transcript.querySelectorAll('pre').forEach(function (pre) {
			if (pre.querySelector('.copy')) return;
			var button = document.createElement('button');
			button.type = 'button';
			button.className = 'copy';
			button.textContent = text('copy', 'copy');
			var attempt = 0;
			var reset;
			button.addEventListener('click', async function (event) {
				event.stopPropagation();
				var current = ++attempt;
				clearTimeout(reset);
				button.textContent = text('copy', 'copy');
				try {
					var clipboard = navigator.clipboard;
					if (!clipboard || typeof clipboard.writeText !== 'function') return;
					// Read even a large archive only on demand. Search marks preserve
					// textContent; the button itself is not part of the copied text.
					var value = '';
					for (var node = pre.firstChild; node && node !== button; node = node.nextSibling) {
						value += node.textContent;
					}
					await clipboard.writeText(value);
				} catch (error) {
					return;
				}
				if (current !== attempt) return;
				button.textContent = text('copied', 'copied');
				reset = setTimeout(function () { button.textContent = text('copy', 'copy'); }, 1200);
			});
			pre.appendChild(button);
		});
	}

	function paint() {
		renderMarkdown();
		addCopyButtons();
	}

	// ── disclosures ──────────────────────────────────────────────────────────
	function setByUser(folds, open) {
		folds.forEach(function (fold) {
			// Even an explicit expand-all on an already open fold takes ownership.
			// Respect that choice through query edits until the search is cleared.
			autoOpened.delete(fold);
			if (searchInput.value) manualFolds.add(fold);
			fold.setAttribute('data-open', open ? '1' : '0');
		});
		if (open && highlightRevealed(folds, 0)) {
			// Token spans can only split an existing match into more marks. No
			// previously unmarked block can gain budget. Don't rerun filtering,
			// reopen folds or read a new query that is still being debounced.
			markedBlocks.forEach(function (block) {
				if (marks.length < maxMarks) searchBlock(block, appliedPattern);
			});
		}
	}

	function setAll(open) {
		setByUser(transcript.querySelectorAll('[data-fold]'), open);
	}

	document.addEventListener('click', function (event) {
		var head = event.target && event.target.closest ? event.target.closest('.head') : null;
		if (!head) return;
		var fold = head.parentElement;
		if (!fold || !fold.hasAttribute('data-fold')) return;
		setByUser([fold], fold.getAttribute('data-open') !== '1');
	});

	document.querySelectorAll('.bar button[data-act]').forEach(function (button) {
		button.addEventListener('click', function () {
			setAll(button.getAttribute('data-act') === 'expand');
		});
	});

	// ── search ───────────────────────────────────────────────────────────────
	// This is a page-wide DOM budget, not a limit on the number of matching blocks.
	var maxMarks = 512;
	var marks = [];
	var markedBlocks = [];
	var appliedPattern;

	function clearMarks(start) {
		var parents = new Set();
		marks.splice(start).forEach(function (mark) {
			var parent = mark.parentNode;
			if (!parent) return;
			parent.replaceChild(document.createTextNode(mark.textContent), mark);
			parents.add(parent);
		});
		parents.forEach(function (parent) { parent.normalize(); });
	}

	function searchBlock(root, pattern, opened) {
		// Match the original text across inline formatting, excluding UI controls.
		// Regex indices refer to the source, even when lowercasing would change its length.
		var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		var nodes = [];
		var body = '';
		while (walker.nextNode()) {
			var node = walker.currentNode;
			if (!node.nodeValue || node.parentElement.closest('.copy, .hint, script, style')) continue;
			body += node.nodeValue;
			// Later matches still need their containing folds even without a mark.
			if (marks.length < maxMarks || root.hasAttribute('data-fold')) nodes.push(node);
		}
		pattern.lastIndex = 0;
		var match = pattern.exec(body);
		if (!match) return false;

		// Split a match spanning several text nodes without flattening the markup.
		var offset = 0;
		for (var i = 0; i < nodes.length && match; i++) {
			var target = nodes[i];
			var value = target.nodeValue;
			var end = offset + value.length;
			if (opened && match.index < end) revealMatch(target, root, opened);
			if (match.index < end && marks.length < maxMarks) {
				var fragment = document.createDocumentFragment();
				var cursor = 0;
				while (match && match.index < end && marks.length < maxMarks) {
					var start = Math.max(0, match.index - offset);
					var finish = match.index + match[0].length;
					if (start > cursor) fragment.appendChild(document.createTextNode(value.slice(cursor, start)));
					var mark = document.createElement('mark');
					cursor = Math.min(value.length, finish - offset);
					mark.textContent = value.slice(start, cursor);
					fragment.appendChild(mark);
					marks.push(mark);
					if (finish > end) break;
					match = pattern.exec(body);
				}
				if (cursor < value.length) fragment.appendChild(document.createTextNode(value.slice(cursor)));
				target.parentNode.replaceChild(fragment, target);
			}
			// After the mark budget runs out, advance past matches contained in
			// this node, but retain one spanning the next node's disclosure chain.
			if (marks.length === maxMarks && i + 1 < nodes.length) {
				while (match && match.index + match[0].length <= end) match = pattern.exec(body);
			}
			offset = end;
		}
		return true;
	}

	function revealMatch(target, root, opened) {
		// Only a direct .body is hidden by its fold. The fold's own heading
		// and the final answer are visible without opening that fold.
		for (var node = target.parentElement; node && node !== root; node = node.parentElement) {
			if (!node.classList.contains('body')) continue;
			var fold = node.parentElement;
			if (!fold.hasAttribute('data-fold') || fold.getAttribute('data-open') !== '0' || manualFolds.has(fold)) continue;
			fold.setAttribute('data-open', '1');
			autoOpened.add(fold);
			if (pendingCode.has(fold)) opened.push(fold);
		}
	}

	function applySearch() {
		var query = (searchInput.value || '').trim();
		var pattern = query ? new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'giu') : null;
		appliedPattern = pattern;
		markedBlocks = [];
		clearMarks(0);
		autoOpened.forEach(function (fold) { fold.setAttribute('data-open', '0'); });
		autoOpened.clear();
		if (!query) manualFolds.clear();
		// Keep terminal-hidden messages out of both the transcript and search until enabled.
		var hits = 0;
		Array.prototype.forEach.call(transcript.children, function (block) {
			// Never inspect, hide, auto-open or count the raw archive during search.
			if (block.classList.contains('archive')) return;
			var excluded = !showHiddenMessages && block.hasAttribute('data-hidden-message');
			var opened = [];
			var markStart = marks.length;
			var found = !excluded && (!pattern || searchBlock(block, pattern, opened));
			if (found && block.hidden) opened.push(block);
			block.hidden = !found;
			// Finish walking the original text nodes before replacing any of them.
			// Only this block's new marks can need remapping during search.
			if (opened.length && highlightRevealed(opened, markStart)) {
				searchBlock(block, pattern);
			}
			if (marks.length > markStart) markedBlocks.push(block);
			if (found && query) hits += 1;
		});
		matchesLabel.textContent = !query ? '' : hits
			? text('matches', '{count}').replace('{count}', String(hits))
			: text('noMatches', 'no matches');
	}

	if (hiddenToggle) {
		hiddenToggle.addEventListener('click', function () {
			showHiddenMessages = !showHiddenMessages;
			hiddenToggle.setAttribute('aria-pressed', String(showHiddenMessages));
			applySearch();
		});
	}

	var searchTimer;
	searchInput.addEventListener('input', function () {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(applySearch, 120);
	});

	// ── conversation index ───────────────────────────────────────────────────
	var userBlocks = Array.prototype.slice.call(transcript.querySelectorAll('[data-user="1"]'));
	var links = {};
	document.querySelectorAll('#toc-list a[data-target]').forEach(function (link) {
		links[link.getAttribute('data-target')] = link;
		link.addEventListener('click', function (event) {
			event.preventDefault();
			var target = document.getElementById(link.getAttribute('data-target'));
			if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
		});
	});

	function activate(block) {
		Object.keys(links).forEach(function (id) { links[id].classList.remove('active'); });
		var link = block ? links[block.id] : undefined;
		if (link) {
			link.classList.add('active');
			if (link.scrollIntoView) link.scrollIntoView({ block: 'nearest' });
		}
	}

	if (window.IntersectionObserver) {
		var observer = new IntersectionObserver(function (entries) {
			entries.forEach(function (entry) {
				if (entry.isIntersecting) activate(entry.target);
			});
		}, { rootMargin: '-5% 0px -80% 0px' });
		userBlocks.forEach(function (block) { observer.observe(block); });
	}

	function jump(delta) {
		var position = window.scrollY;
		var candidates = userBlocks.filter(function (block) { return !block.hidden; });
		if (!candidates.length) return;
		var index = 0;
		for (var i = 0; i < candidates.length; i++) {
			if (candidates[i].offsetTop <= position + 4) index = i;
		}
		var next = candidates[Math.min(candidates.length - 1, Math.max(0, index + delta))];
		activate(next);
		next.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}

	// ── keyboard ─────────────────────────────────────────────────────────────
	document.addEventListener('keydown', function (event) {
		if (event.target === searchInput) {
			if (event.key === 'Escape') {
				searchInput.value = '';
				applySearch();
				searchInput.blur();
			}
			return;
		}
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.target && event.target.tagName === 'INPUT') return;
		if (event.key === 'e') setAll(true);
		else if (event.key === 'c') setAll(false);
		else if (event.key === '/') {
			event.preventDefault();
			searchInput.focus();
		} else if (event.key === 'j') jump(1);
		else if (event.key === 'k') jump(-1);
	});

	setupMarkdown();
	paint();
})();
