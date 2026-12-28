import { trySendHtmlEmail } from '@/lib/mail-service';

type PaymentOutcome = 'paid' | 'failed';

const recipients = ['tickets@reecatravel.co.bw', 'toporapula@gmail.com'];
const htmlEntities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => htmlEntities[character]);

export async function sendCybersourcePaymentAlert(
  orderId: string,
  amount: number,
  outcome: PaymentOutcome,
  gatewayStatus: string
): Promise<void> {
  const label = outcome === 'paid' ? 'Payment confirmed' : 'Payment failed';
  const safeOrderId = escapeHtml(orderId);
  const safeGatewayStatus = escapeHtml(gatewayStatus);
  const html = `
    <div style="font-family:Arial,sans-serif;color:#17202a;max-width:560px">
      <h2 style="color:${outcome === 'paid' ? '#0f766e' : '#b91c1c'}">${label}</h2>
      <p>CyberSource reported a verified payment outcome.</p>
      <p><strong>Booking reference:</strong> ${safeOrderId}<br />
         <strong>Amount:</strong> ${amount.toFixed(2)} BWP<br />
         <strong>Gateway status:</strong> ${safeGatewayStatus}</p>
    </div>
  `;
  const subject = `${label} - ${orderId}`;

  for (const recipient of recipients) {
    const result = await trySendHtmlEmail(recipient, subject, html);
    if (!result.ok) {
      console.error('[CYBS-PAYMENT-ALERT] Email failed', {
        orderId,
        outcome,
        recipient,
        error: result.error,
      });
    }
  }
}
