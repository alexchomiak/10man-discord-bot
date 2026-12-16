export async function readApiResponse(response) {
  let result;
  try {
    result = await response.json();
  } catch {
    const error = new Error(response.ok
      ? 'The server returned an invalid response. Please try again.'
      : `Request failed (${response.status}). The server or gateway is unavailable. Please try again.`);
    error.status = response.status;
    throw error;
  }
  if (!response.ok || result?.ok === false) {
    const error = new Error(result?.error || result?.message || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return result;
}
