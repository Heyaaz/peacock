(function () {
  try {
    var text = __TEXT__;
    var forward = __FORWARD__;
    var next = __NEXT__;
    var query = String(text).toLocaleLowerCase();
    var HIGHLIGHT = "peacock-find";
    var state = window.__peacockPaneFind;
    var docs = [document];
    var nodes = [];

    function visible(element) {
      try {
        return typeof element.checkVisibility === "function" ? element.checkVisibility() : true;
      } catch (error) {
        return true;
      }
    }

    function collect(root, depth) {
      if (depth > 8) return;
      var doc = root.nodeType === 9 ? root : root.ownerDocument;
      if (docs.indexOf(doc) === -1) docs.push(doc);
      var walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
      var current = walker.nextNode();
      while (current) {
        if (current.nodeType === 3) {
          var parent = current.parentElement;
          if (
            parent &&
            current.nodeValue &&
            current.nodeValue.trim() &&
            !parent.closest("script, style, noscript, textarea") &&
            visible(parent)
          ) {
            nodes.push(current);
          }
        } else {
          if (current.shadowRoot) collect(current.shadowRoot, depth + 1);
          if (current.tagName === "IFRAME") {
            try {
              var inner = current.contentDocument;
              if (inner && inner.body) collect(inner.body, depth + 1);
            } catch (error) {}
          }
        }
        current = walker.nextNode();
      }
    }

    function clearHighlights(list) {
      for (var index = 0; index < list.length; index += 1) {
        try {
          list[index].defaultView.CSS.highlights.delete(HIGHLIGHT);
        } catch (error) {}
      }
    }

    function ensureStyle(doc) {
      try {
        if (doc.getElementById("peacock-find-style")) return;
        var style = doc.createElement("style");
        style.id = "peacock-find-style";
        style.textContent = "::highlight(" + HIGHLIGHT + "){background-color:#ffe066;color:#111}";
        (doc.head || doc.documentElement).appendChild(style);
      } catch (error) {}
    }

    function matchesIn(node) {
      var value = node.nodeValue.toLocaleLowerCase();
      var positions = [];
      var cursor = 0;
      while (query && cursor <= value.length) {
        var found = value.indexOf(query, cursor);
        if (found === -1) break;
        positions.push(found);
        cursor = found + query.length;
      }
      return positions;
    }

    function rangeOf(node, position) {
      var range = node.ownerDocument.createRange();
      range.setStart(node, position);
      range.setEnd(node, Math.min(node.nodeValue.length, position + query.length));
      return range;
    }

    if (state && state.docs) clearHighlights(state.docs);
    collect(document.body || document.documentElement, 0);
    var total = 0;
    var counts = [];
    for (var index = 0; index < nodes.length; index += 1) {
      var positions = matchesIn(nodes[index]);
      counts.push(positions);
      total += positions.length;
    }
    if (total === 0) {
      window.__peacockPaneFind = { query: query, index: -1, total: 0, docs: docs };
      return { active: 0, total: 0 };
    }

    var activeIndex;
    if (next && state && state.query === query && typeof state.index === "number") {
      activeIndex = state.index + (forward ? 1 : -1);
    } else {
      activeIndex = forward ? 0 : total - 1;
    }
    activeIndex = ((activeIndex % total) + total) % total;

    if (typeof Highlight === "function") {
      var byDocument = new Map();
      for (var nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
        for (var matchIndex = 0; matchIndex < counts[nodeIndex].length; matchIndex += 1) {
          var owner = nodes[nodeIndex].ownerDocument;
          if (!byDocument.has(owner)) byDocument.set(owner, []);
          if (byDocument.get(owner).length < 5000) {
            byDocument.get(owner).push(rangeOf(nodes[nodeIndex], counts[nodeIndex][matchIndex]));
          }
        }
      }
      byDocument.forEach(function (ranges, owner) {
        try {
          ensureStyle(owner);
          var Constructor = owner.defaultView.Highlight || Highlight;
          owner.defaultView.CSS.highlights.set(HIGHLIGHT, new Constructor(...ranges));
        } catch (error) {}
      });
    }

    var remaining = activeIndex;
    for (var target = 0; target < nodes.length; target += 1) {
      var nodeMatches = counts[target];
      if (remaining >= nodeMatches.length) {
        remaining -= nodeMatches.length;
        continue;
      }
      var node = nodes[target];
      var range = rangeOf(node, nodeMatches[remaining]);
      try {
        var selection = node.ownerDocument.defaultView.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch (error) {}
      var holder = node.parentElement;
      if (holder && typeof holder.scrollIntoView === "function") {
        holder.scrollIntoView({ block: "center", inline: "nearest" });
      }
      break;
    }
    window.__peacockPaneFind = { query: query, index: activeIndex, total: total, docs: docs };
    return { active: activeIndex + 1, total: total };
  } catch (error) {
    return { active: 0, total: 0 };
  }
})()