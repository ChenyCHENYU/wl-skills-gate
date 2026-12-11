// Presentation only. Evidence and JSON stay plain; no cursor controls are used.
export const plainText = value => String(value ?? '').replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ');
export function consoleStyle({env=process.env,isTTY=process.stderr.isTTY===true}={}) {
 const enabled=!Object.hasOwn(env,'NO_COLOR')&&env.TERM!=='dumb'&&env.FORCE_COLOR!=='0'&&(isTTY||!!env.FORCE_COLOR);
 const paint=code=>value=>enabled?`\u001b[${code}m${plainText(value)}\u001b[0m`:plainText(value);
 return {enabled,green:paint('32'),cyan:paint('36'),yellow:paint('33'),red:paint('31'),dim:paint('90'),bold:paint('1')};
}
