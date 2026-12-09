export type AgendaRouteStop = {
  sellerId: string;
  sellerName: string;
  companyName: string;
  address: string;
  details: Array<[label: string, value: string]>;
};

const CARD_WIDTH = 960;
const CARD_SCALE = 1.5;

const cardStyles = `
  * { box-sizing: border-box; }
  body { margin: 0; background: #ffffff; color: #18392d; font: 18px/1.5 Arial, sans-serif; }
  main { width: ${CARD_WIDTH}px; padding: 36px; background: #f2f7f4; overflow-wrap: anywhere; }
  header { padding: 28px; border-radius: 18px; background: #0c6f3d; color: #ffffff; }
  header p { margin: 0; }
  h1 { margin: 8px 0; font-size: 34px; line-height: 1.25; }
  .brand { font-size: 14px; font-weight: bold; letter-spacing: 2px; }
  article { margin-top: 20px; padding: 24px; border: 1px solid #cdded4; border-radius: 16px; background: #ffffff; }
  h2 { margin: 0 0 16px; font-size: 23px; line-height: 1.35; }
  .address { margin: 0 0 18px; padding: 14px 18px; background: #eaf5ed; border-left: 4px solid #0c6f3d; border-radius: 6px; white-space: pre-wrap; }
  .details p { margin: 5px 0; white-space: pre-wrap; }
  strong { font-weight: 700; }
  footer { margin-top: 24px; color: #52695c; font-size: 14px; text-align: center; }
`;

const jpegFilename = (name: string) => {
  const safeName = Array.from(name.normalize("NFC"))
    .filter((character) => character.charCodeAt(0) >= 32)
    .join("")
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 160);
  if (!safeName) throw new Error(`O nome do vendedor não permite criar um arquivo: ${name}`);
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeName) ? `_${safeName}` : safeName;
};

const appendText = (parent: HTMLElement, tag: string, text: string, className?: string) => {
  const element = parent.ownerDocument.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  parent.appendChild(element);
  return element;
};

const renderCard = (doc: Document, sellerName: string, dateLabel: string, stops: AgendaRouteStop[]) => {
  const card = doc.createElement("main");
  const header = doc.createElement("header");
  card.appendChild(header);
  appendText(header, "p", "ODONTOART · AGENDA", "brand");
  appendText(header, "h1", sellerName);
  appendText(header, "p", `${dateLabel} · ${stops.length} visita(s)`);
  stops.forEach((stop, index) => {
    const article = doc.createElement("article");
    card.appendChild(article);
    appendText(article, "h2", `${index + 1}. ${stop.companyName}`);
    const address = appendText(article, "div", "", "address");
    appendText(address, "strong", "Endereço completo");
    appendText(address, "div", stop.address);
    const details = appendText(article, "div", "", "details");
    stop.details.forEach(([label, value]) => {
      const line = appendText(details, "p", "");
      appendText(line, "strong", `${label}: `);
      line.appendChild(doc.createTextNode(value));
    });
  });
  appendText(card, "footer", "Odontoart · Visitas na ordem da rota");
  doc.body.replaceChildren(card);
  return card;
};

/** Captures one complete card per seller, independent of the expanded cards and page theme. */
export const downloadAgendaRouteJpegs = async (stops: AgendaRouteStop[], dateLabel: string) => {
  if (stops.length === 0) throw new Error("Não há rotas de vendedores para baixar nesta data.");
  const sellers = new Map<string, AgendaRouteStop[]>();
  for (const stop of stops) {
    if (!stop.sellerId || !stop.sellerName.trim()) {
      throw new Error(`A visita de ${stop.companyName} está sem identificação ou nome do vendedor. Corrija o cadastro antes de baixar.`);
    }
    const group = sellers.get(stop.sellerId);
    if (group) group.push(stop);
    else sellers.set(stop.sellerId, [stop]);
  }

  const { default: html2canvas } = await import("html2canvas");
  // An isolated document avoids unsupported Tailwind colors and dark-mode inheritance.
  const frame = document.createElement("iframe");
  frame.title = "Preparação dos cards da Agenda";
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${CARD_WIDTH}px;height:1000px;border:0;pointer-events:none;`;
  frame.tabIndex = -1;
  const files: Array<{ filename: string; blob: Blob }> = [];
  const usedFilenames = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) => {
      frame.onload = () => resolve();
      frame.onerror = () => reject(new Error("Não foi possível preparar a imagem das rotas."));
      frame.srcdoc = "<!doctype html><html lang='pt-BR'><head><meta charset='utf-8'></head><body></body></html>";
      document.body.appendChild(frame);
    });
    const doc = frame.contentDocument;
    if (!doc) throw new Error("Não foi possível acessar o documento de exportação.");
    const style = doc.createElement("style");
    style.textContent = cardStyles;
    doc.head.appendChild(style);
    await doc.fonts.ready;

    for (const sellerStops of sellers.values()) {
      const sellerName = sellerStops[0].sellerName;
      try {
        const card = renderCard(doc, sellerName, dateLabel, sellerStops);
        const height = Math.ceil(card.getBoundingClientRect().height);
        if (height * CARD_SCALE > 32767) {
          throw new Error("A rota excede a altura suportada para um único JPEG.");
        }
        const canvas = await html2canvas(card, {
          backgroundColor: "#f2f7f4",
          scale: CARD_SCALE,
          width: CARD_WIDTH,
          height,
          windowWidth: CARD_WIDTH,
          windowHeight: height,
          scrollX: 0,
          scrollY: 0,
          logging: false,
        });
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((result) => {
            if (result?.type === "image/jpeg") resolve(result);
            else reject(new Error("O navegador não conseguiu gerar um JPEG válido."));
          }, "image/jpeg", 0.95);
        });
        canvas.width = 0;
        canvas.height = 0;
        const base = jpegFilename(sellerName);
        let filename = `${base}.jpeg`;
        let suffix = 2;
        while (usedFilenames.has(filename.toLocaleLowerCase("pt-BR"))) {
          filename = `${base} (${suffix++}).jpeg`;
        }
        usedFilenames.add(filename.toLocaleLowerCase("pt-BR"));
        files.push({ filename, blob });
      } catch (error) {
        throw new Error(`Falha ao gerar a rota de ${sellerName}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  } finally {
    frame.remove();
  }

  // Generate every image successfully before starting the batch of downloads.
  for (const file of files) {
    const url = URL.createObjectURL(file.blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.filename;
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }
};
