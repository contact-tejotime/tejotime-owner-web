import type { WhatsAppPreview } from "@/lib/types";
import { Icon } from "@/components/icons";
import { t } from "@/i18n";

/**
 * A WhatsApp chat bubble on a phone: the header image or video, the filled body, the footer, and
 * the buttons under the bubble the way WhatsApp draws them. What the store will see.
 */
export default function PhonePreview({ preview, caption }: { preview: WhatsAppPreview | null; caption?: string }) {
  return (
    <figure style={{ margin: 0 }}>
      <div className="wa-phone">
        <div className="wa-phone-bar">
          <Icon name="whatsapp" size={18} /> TejoTime
        </div>
        <div className="wa-phone-body">
          {preview ? (
            <>
              <div className="wa-bubble">
                {preview.header?.type === "image" && (
                  // Meta fetches the same public URL on every send; the preview shows exactly it.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img className="wa-bubble-media" src={preview.header.url} alt="" />
                )}
                {preview.header?.type === "video" && (
                  <div className="wa-bubble-video">
                    <Icon name="play" size={16} /> {t.whatsapp.previewVideo}
                  </div>
                )}
                <div className="wa-bubble-text">{preview.body}</div>
                {preview.footer && <div className="wa-bubble-footer">{preview.footer}</div>}
                <div className="wa-bubble-time">{t.whatsapp.previewTime}</div>
              </div>
              {preview.buttons.map((b, i) => (
                <div key={i} className="wa-bubble-btn" title={b.url}>
                  <Icon name={b.type === "url" ? "externalLink" : "reply"} size={14} />
                  {b.text}
                </div>
              ))}
            </>
          ) : null}
        </div>
      </div>
      {caption && (
        <figcaption className="wa-muted" style={{ marginTop: 8 }}>
          {caption}
        </figcaption>
      )}
    </figure>
  );
}
