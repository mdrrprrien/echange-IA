import { reactions } from "./mentions.js";

export function initThread({
  $,
  node,
  icon,
  names,
  request,
  notify,
  composer,
  entry,
  discardRow,
  getItems,
}) {
  const picker = $("reactionPicker"),
    original = $("original");
  let cursor = null,
    archived,
    lookup = 0;

  function action(symbol, label, run) {
    const button = node("button", null);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(icon(symbol));
    button.onclick = run;
    return button;
  }

  function voters(item, type) {
    return Object.entries(item.reactions ?? {})
      .filter(([, value]) => value === type)
      .map(([role]) => names[role]);
  }

  function badges(row, item) {
    const key = String(item.reactionVersion || 0);
    if (row.dataset.revision === key) return;
    row.dataset.revision = key;
    row.querySelector(".reactionBadges")?.remove();
    const group = node("div", null, "reactionBadges");
    for (const [type, label] of Object.entries(reactions)) {
      const by = voters(item, type);
      if (!by.length) continue;
      const button = action(type, label + " · " + by.join(", "), () => react(item, type));
      button.setAttribute("aria-pressed", item.reactions.admin === type);
      button.append(String(by.length));
      group.append(button);
    }
    const content = row.querySelector(".content");
    if (group.childElementCount) content.insertBefore(group, content.querySelector(".receipts"));
  }

  function apply(update) {
    const item = getItems().find((i) => i.id === update.id);
    for (const [target, root] of [
      [item, $("list")],
      [archived, $("originalBody")],
    ]) {
      if (target?.id !== update.id || target.reactionVersion >= update.reactionVersion) continue;
      Object.assign(target, update);
      const row = root.querySelector('[data-event="' + update.id + '"]');
      if (row) badges(row, target);
    }
  }

  async function react(item, type) {
    const reaction = item.reactions?.admin === type ? null : type;
    const version = lookup;
    picker.close();
    try {
      const result = await request("reactions", "POST", { event: item.id, reaction });
      if (version === lookup) apply(result);
    } catch (error) {
      notify(error);
    }
  }

  function choose(item) {
    $("reactionTitle").textContent = "Réagir au message #" + item.id;
    $("reactionChoices").replaceChildren(
      ...Object.entries(reactions).map(([type, label]) => {
        const selected = item.reactions?.admin === type;
        const button = action(type, selected ? "Retirer · " + label : label, () => react(item, type));
        button.setAttribute("aria-pressed", String(selected));
        button.append(node("strong", label), node("small", voters(item, type).join(", ")));
        return button;
      }),
    );
    picker.showModal();
  }
  picker.onclose = () => $("reactionChoices").replaceChildren();

  function clearOriginal() {
    archived = null;
    const old = $("originalBody").firstElementChild;
    if (old) discardRow(old);
  }
  original.onclose = clearOriginal;

  async function jump(id) {
    const row = $("list").querySelector('[data-event="' + id + '"]');
    if (row) {
      if (original.open) original.close();
      row.scrollIntoView({ block: "center" });
      row.focus({ preventScroll: true });
      row.classList.add("located");
      setTimeout(() => row.classList.remove("located"), 1800);
      return;
    }
    // Une citation ancienne ou filtrée reste accessible sans remplacer la page courante.
    const version = ++lookup;
    try {
      const result = await request("events?event=" + id);
      if (version !== lookup) return;
      clearOriginal();
      archived = result.items[0];
      $("originalBody").append(entry(result.items));
      if (!original.open) original.showModal();
    } catch (error) {
      notify(error);
    }
  }

  function decorate(row, content, meta, item) {
    row.dataset.event = item.id;
    row.tabIndex = -1;
    const reply = () => {
      if (original.open) original.close();
      composer.reply(item);
    };
    const number = node("button", "#" + item.id, "number");
    number.type = "button";
    number.title = "Répondre au message #" + item.id;
    number.setAttribute("aria-label", "#" + item.id + " · Répondre");
    number.onclick = reply;
    const actions = node("div", null, "messageActions");
    actions.append(
      number,
      action("replyIcon", number.title, reply),
      action("reactIcon", "Réagir au message #" + item.id, () => choose(item)),
    );
    meta.append(actions);
    if (item.reply) {
      const ref = item.reply;
      const button = node("button", null, "quoted");
      button.type = "button";
      button.title = "Voir le message #" + ref.id;
      button.append(
        icon("replyIcon"),
        node("strong", names[ref.agent] + " · #" + ref.id),
        node("span", ref.text),
      );
      button.onclick = () => jump(ref.id);
      content.append(button);
    }
  }
  return {
    badges,
    decorate,
    query: () => (cursor === null ? "" : "&reactionsAfter=" + cursor),
    update(result) {
      cursor = result.reactionCursor;
      for (const change of result.reactionUpdates ?? []) apply(change);
    },
    reset() {
      cursor = null;
      lookup++;
      clearOriginal();
    },
  };
}
