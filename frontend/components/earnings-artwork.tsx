import type { ReactNode, RefObject } from "react"

export function EarningsArtwork({ artworkRef, description, children }: {
  artworkRef: RefObject<SVGSVGElement | null>
  description: string
  children: ReactNode
}) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="480" height="336" viewBox="0 0 480 336" ref={artworkRef} role="img" aria-label={description}>
      <defs>
        <linearGradient id="plum" x1="0" y1="0" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop stopColor="#40162f"/><stop offset="1" stopColor="#642447"/></linearGradient>
        <linearGradient id="creamLink" x2=".3" y2="1"><stop stopColor="#ffede4"/><stop offset="1" stopColor="#ffc1ca"/></linearGradient>
        <linearGradient id="coralLink" x2=".3" y2="1"><stop stopColor="#ffbd9a"/><stop offset="1" stopColor="#ff866c"/></linearGradient>
        <clipPath id="mainClip"><rect width="480" height="256"/></clipPath>
      </defs>
      <rect width="480" height="336" fill="#ffe4d7"/>
      <g clipPath="url(#mainClip)">
        <rect width="480" height="256" fill="url(#plum)"/>
        <circle data-earnings-ring="outer" cx="414" cy="148" r="132" fill="none" stroke="#703451" strokeWidth="1"/>
        <circle data-earnings-ring="inner" cx="414" cy="148" r="112" fill="none" stroke="#703451" strokeWidth="1"/>
        <g transform="translate(315 64) rotate(-13 85 85) scale(1.86)">
          <g transform="translate(0 7)"><path fill="#7d4561" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/><path transform="rotate(180 50 50)" fill="#a84443" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/></g>
          <g transform="translate(0 3.5)"><path fill="#ba778b" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/><path transform="rotate(180 50 50)" fill="#d46453" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/></g>
          <g transform="translate(0 0)"><path fill="url(#creamLink)" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/><path transform="rotate(180 50 50)" fill="url(#coralLink)" d="M9 39 C9 24 20 13 35 13 H57 C65 13 71 19 71 27 C71 35 65 41 57 41 H40 C36 41 34 43 34 47 V56 C34 64 28 70 20 70 C12 70 6 64 6 56 Z"/></g>
        </g>
      </g>
      <g transform="translate(25 19) scale(0.311377)"><path fill="#FFF7F2" fillRule="evenodd" d="M0 35 Q0 16 19 16 H32 Q51 16 51 35 V47 Q51 66 32 66 H19 Q0 66 0 47 Z M16 36 V46 Q16 52 22 52 H29 Q35 52 35 46 V36 Q35 30 29 30 H22 Q16 30 16 36 Z"/>
      <path fill="#FFF7F2" fillRule="evenodd" d="M57 17 H72 V23 C77 18 83 15 91 16 H96 V31 H90 C79 31 73 37 73 48 V64 H57 Z"/>
      <path fill="#FFF7F2" fillRule="evenodd" d="M102 16 H118 V64 H102 Z M102 1 H118 V12 H102 Z"/>
      <path fill="#FFF7F2" fillRule="evenodd" d="M165 21 L159 32 C154 29 148 27 143 27 C140 27 138 28 138 30 C138 33 142 34 148 36 C160 39 167 43 167 51 C167 60 159 66 146 66 C137 66 129 63 123 59 L129 48 C134 52 140 54 146 54 C149 54 152 53 152 51 C152 49 149 48 141 46 C131 43 124 39 124 31 C124 21 133 15 145 15 C153 15 160 17 165 21 Z"/></g>
      <rect data-period-badge="" x="315" y="17" width="101" height="31" rx="15.5" fill="#62334c" stroke="#89536b"/>
      <path d="M0 256h480" fill="none" stroke="#f0bcad" strokeWidth="1"/>
      <g data-card-labels>{children}</g>
    </svg>
  )
}
