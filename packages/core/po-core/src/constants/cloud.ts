/**
 * The fixed host identity the web cockpit gives Po Cloud: it namespaces Po Cloud ids in the
 * cockpit stores and names the cloud's browser transport. Desktop reaches one Po Cloud org at a
 * time through the loopback proxy, so one constant UUID is enough.
 */
export const PO_CLOUD_HOST_ID = '00000000-0000-4000-8000-0000000c10d0';
