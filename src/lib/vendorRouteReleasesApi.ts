import { deleteNativeApi, getNativeApi, postNativeApi } from "./nativeApi";

export type VendorRouteRelease = {
  vendor_user_id: string;
  release_date: string;
};

export const fetchVendorRouteReleases = async (releaseDates: string[]) => {
  const uniqueDates = [...new Set(releaseDates)];
  if (uniqueDates.length === 0) return [];
  const query = new URLSearchParams({ releaseDates: uniqueDates.join(",") });
  const result = await getNativeApi<{ data: VendorRouteRelease[] }>(`/api/vendor-route-releases?${query.toString()}`);
  return result.data;
};

export const grantVendorRouteRelease = async (vendorUserId: string, releaseDate: string) => {
  await postNativeApi<{ data: unknown }>("/api/vendor-route-releases", {
    vendor_user_id: vendorUserId,
    release_date: releaseDate,
  });
};

export const revokeVendorRouteRelease = async (vendorUserId: string, releaseDate: string) => {
  await deleteNativeApi(
    `/api/vendor-route-releases/${encodeURIComponent(vendorUserId)}/${encodeURIComponent(releaseDate)}`,
  );
};
