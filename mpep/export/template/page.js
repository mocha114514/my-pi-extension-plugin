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
					var body = escapeHtml(code);
					if (window.hljs) {
						try {
							body = lang && hljs.getLanguage(lang)
								? hljs.highlight(code, { language: lang }).value
								: hljs.highlightAuto(code).value;
						} catch (error) {
							body = escapeHtml(code);
						}
					}
					return '<pre><code class="hljs">' + body + '</code></pre>';
				}
			}
		});
	}

	function renderMarkdown() {
		transcript.querySelectorAll('[data-md]').forEach(function (node) {
			if (node.dataset.rendered === '1') return;
			var source = node.textContent || '';
			try {
				node.innerHTML = window.marked ? marked.parse(source) : escapeHtml(source).replace(/\n/g, '<br>');
			} catch (error) {
				node.textContent = source;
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
	function setByUser(fold, open) {
		// Even an explicit expand-all on an already open fold takes ownership.
		// Respect that choice through query edits until the search is cleared.
		autoOpened.delete(fold);
		if (searchInput.value) manualFolds.add(fold);
		fold.setAttribute('data-open', open ? '1' : '0');
	}

	function setAll(open) {
		transcript.querySelectorAll('[data-fold]').forEach(function (fold) {
			setByUser(fold, open);
		});
	}

	document.addEventListener('click', function (event) {
		var head = event.target && event.target.closest ? event.target.closest('.head') : null;
		if (!head) return;
		var fold = head.parentElement;
		if (!fold || !fold.hasAttribute('data-fold')) return;
		setByUser(fold, fold.getAttribute('data-open') !== '1');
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

	function clearMarks() {
		var parents = new Set();
		marks.forEach(function (mark) {
			var parent = mark.parentNode;
			if (!parent) return;
			parent.replaceChild(document.createTextNode(mark.textContent), mark);
			parents.add(parent);
		});
		marks = [];
		parents.forEach(function (parent) { parent.normalize(); });
	}

	function searchBlock(root, pattern) {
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
			if (match.index < end) revealMatch(target, root);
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

	function revealMatch(target, root) {
		// Only a direct .body is hidden by its fold. The fold's own heading
		// and the final answer are visible without opening that fold.
		for (var node = target.parentElement; node && node !== root; node = node.parentElement) {
			if (!node.classList.contains('body')) continue;
			var fold = node.parentElement;
			if (!fold.hasAttribute('data-fold') || fold.getAttribute('data-open') !== '0' || manualFolds.has(fold)) continue;
			fold.setAttribute('data-open', '1');
			autoOpened.add(fold);
		}
	}

	function applySearch() {
		var query = (searchInput.value || '').trim();
		var pattern = query ? new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'giu') : null;
		clearMarks();
		autoOpened.forEach(function (fold) { fold.setAttribute('data-open', '0'); });
		autoOpened.clear();
		if (!query) manualFolds.clear();
		// Keep terminal-hidden messages out of both the transcript and search until enabled.
		var hits = 0;
		Array.prototype.forEach.call(transcript.children, function (block) {
			// Never inspect, hide, auto-open or count the raw archive during search.
			if (block.classList.contains('archive')) return;
			var excluded = !showHiddenMessages && block.hasAttribute('data-hidden-message');
			var found = !excluded && (!pattern || searchBlock(block, pattern));
			block.hidden = !found;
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
