const DAY_MS = 86_400_000;
const SVG_NS = "http://www.w3.org/2000/svg";

function dayNumber(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return null;
    const instant = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value
        ? Math.floor(instant / DAY_MS) : null;
}

function dateAt(day) {
    return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function hydrationChartModel(daily, goalMl, from, to, maxDays = 14) {
    const first = dayNumber(from);
    const last = dayNumber(to);
    if (first === null || last === null || last < first) return { days: [], goalMl: null, scaleMl: 500 };
    const amountByDate = new Map();
    for (const row of Array.isArray(daily) ? daily : []) {
        const amount = Number(row.amountMl);
        if (dayNumber(row.date) !== null && Number.isFinite(amount) && amount >= 0) amountByDate.set(row.date, amount);
    }
    const count = Math.min(Math.max(1, Math.floor(maxDays) || 14), last - first + 1);
    const days = Array.from({ length: count }, (_, index) => {
        const date = dateAt(last - count + 1 + index);
        return { date, amountMl: amountByDate.get(date) || 0 };
    });
    const parsedGoal = Number(goalMl);
    const goal = goalMl != null && Number.isFinite(parsedGoal) && parsedGoal > 0 ? parsedGoal : null;
    const peak = Math.max(500, goal || 0, ...days.map(day => day.amountMl));
    return { days, goalMl: goal, scaleMl: Math.ceil(peak / 500) * 500 };
}

export function createHydrationChart(doc, water, from, to) {
    const model = hydrationChartModel(water?.daily, water?.goalMl, from, to);
    const figure = doc.createElement("figure");
    figure.className = "hydration-chart";
    if (!model.days.length) {
        figure.textContent = "No dates are available for this period.";
        return figure;
    }
    const isLimit = Boolean(water?.clinicianLimit);
    const targetName = isLimit ? "Current recorded fluid limit" : "Current daily goal";
    const legend = doc.createElement("div");
    legend.className = "hydration-chart-legend";
    const barsKey = doc.createElement("span");
    barsKey.className = "hydration-chart-key";
    barsKey.textContent = "Water logged";
    legend.append(barsKey);
    if (model.goalMl !== null) {
        const lineKey = doc.createElement("span");
        lineKey.className = `hydration-chart-key hydration-chart-target-key${isLimit ? " hydration-chart-limit-key" : ""}`;
        lineKey.textContent = `${targetName}: ${model.goalMl} ml`;
        legend.append(lineKey);
    }
    figure.append(legend);

    const viewport = doc.createElement("div");
    viewport.className = "hydration-chart-viewport";
    const width = Math.max(680, model.days.length * 52 + 68);
    const left = 48, right = 16, top = 24, bottom = 185;
    const height = bottom - top;
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} 225`);
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", "225");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `Daily water logged for ${model.days.length} days. ${model.goalMl === null ? "No daily target is set." : `${targetName} line at ${model.goalMl} milliliters.`}`);
    const add = (kind, attributes, label) => {
        const node = doc.createElementNS(SVG_NS, kind);
        for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
        if (label !== undefined) node.textContent = label;
        svg.append(node);
        return node;
    };
    for (const [value, y] of [[model.scaleMl, top], [0, bottom]]) {
        add("line", { x1: left, x2: width - right, y1: y, y2: y, class: "hydration-chart-gridline" });
        add("text", { x: 2, y: y + 4, class: "hydration-chart-axis" }, value === 0 ? "0" : `${value} ml`);
    }
    if (model.goalMl !== null) {
        const y = bottom - model.goalMl / model.scaleMl * height;
        add("line", { x1: left, x2: width - right, y1: y, y2: y, class: isLimit ? "hydration-chart-limit-line" : "hydration-chart-goal-line" });
    }
    const gap = (width - left - right) / model.days.length;
    model.days.forEach((day, index) => {
        const barHeight = day.amountMl / model.scaleMl * height;
        const center = left + gap * (index + .5);
        const bar = add("rect", {
            x: center - Math.min(26, gap * .5) / 2,
            y: bottom - barHeight,
            width: Math.min(26, gap * .5),
            height: Math.max(0, barHeight),
            rx: 5,
            class: isLimit && model.goalMl !== null && day.amountMl > model.goalMl ? "hydration-chart-bar over-limit" : "hydration-chart-bar"
        });
        const title = doc.createElementNS(SVG_NS, "title");
        title.textContent = `${day.date}: ${day.amountMl} ml`;
        bar.append(title);
        add("text", { x: center, y: 208, "text-anchor": "middle", class: "hydration-chart-date" }, day.date.slice(8, 10) + "/" + day.date.slice(5, 7));
    });
    viewport.append(svg);
    figure.append(viewport);
    const caption = doc.createElement("figcaption");
    caption.textContent = `Most recent ${model.days.length} day${model.days.length === 1 ? "" : "s"} in this period. Bars show daily water logged${model.goalMl === null ? ". Set a daily target to show a reference line." : `; the dashed line shows your ${targetName.toLowerCase()}.`}`;
    figure.append(caption);
    const accessibleValues = doc.createElement("ol");
    accessibleValues.className = "sr-only";
    for (const day of model.days) {
        const item = doc.createElement("li");
        item.textContent = `${day.date}: ${day.amountMl} ml`;
        accessibleValues.append(item);
    }
    figure.append(accessibleValues);
    return figure;
}
