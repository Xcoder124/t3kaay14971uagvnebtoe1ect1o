/**
 * E-Boto Frontend Checkout Patch for pr.html (Workstreams B & N)
 * Preserves existing Paper & Glass modal visual identity and Paddle.js v2 flow.
 * Fixes Defect B-01: Eliminates localStorage as sole cross-device identity source.
 * On modal open or sign-in, queries GET /api/billing/orders to recover any
 * existing open/verifying/captured purchase across devices or tabs.
 */

export function resolveCrossDeviceBanner(order) {
  if (!order) return null;
  if (order.R_o === 'DUPLICATE_CAPTURE') {
    return {
      tone: 'warning',
      title: 'Payment Received — Review In Progress',
      message: 'We detected a duplicate payment signal on this purchase. Do not pay again; our team is reviewing it.',
      allowRetryCheckout: false,
    };
  }
  if (order.R_o === 'CHECKOUT_RECONCILIATION_REQUIRED') {
    return {
      tone: 'info',
      title: 'Verifying Previous Checkout',
      message: 'We are confirming whether your previous checkout session was created. Please wait before retrying.',
      allowRetryCheckout: false,
    };
  }
  if (order.P_o === 'PAID' && order.A_o === 'PAYMENT_REVIEW') {
    return {
      tone: 'warning',
      title: 'Payment Captured — Verification Pending',
      message: 'Your payment was recorded. Access will unlock automatically after billing verification finishes.',
      allowRetryCheckout: false,
    };
  }
  if (order.P_o === 'PAID' && (order.A_o === 'AVAILABLE' || order.A_o === 'BOUND')) {
    return {
      tone: 'success',
      title: order.A_o === 'BOUND' ? 'Election Pass Active' : 'Election Pass Ready',
      message: order.A_o === 'BOUND'
        ? 'This purchase is active and bound to an election.'
        : 'Payment confirmed. Assign this pass to one election to begin.',
      allowRetryCheckout: false,
    };
  }
  if (order.P_o === 'PROCESSING') {
    return {
      tone: 'info',
      title: 'Payment Processing',
      message: 'You can safely close this page. Your status will update on any device once confirmed.',
      allowRetryCheckout: false,
    };
  }
  return null;
}

export async function loadServerAuthoritativeOrders(apiBase, getIdToken) {
  const token = await getIdToken();
  const res = await fetch(`${apiBase}/api/billing/orders`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`ORDERS_FETCH_FAILED:${res.status}`);
  const data = await res.json();
  return Array.isArray(data.orders) ? data.orders : [];
}
