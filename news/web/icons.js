const paths = {
  refresh:
    "M3 11a9 9 0 0 1 15.36-6.36L21 7M21 3v4h-4M21 13a9 9 0 0 1-15.36 6.36L3 17M3 21v-4h4",
  settings:
    "m9 3-.6 2.4-1.8 1.1L4.2 6 2.7 8.6l1.8 1.7v3.4l-1.8 1.7L4.2 18l2.4-.5 1.8 1.1L9 21h6l.6-2.4 1.8-1.1 2.4.5 1.5-2.6-1.8-1.7v-3.4l1.8-1.7L19.8 6l-2.4.5-1.8-1.1L15 3ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  dismiss: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M5.6 5.6l12.8 12.8",
  less: "M8 3H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h2M11 7h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2M12 14h6",
};

export function createIcon(document, name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}
