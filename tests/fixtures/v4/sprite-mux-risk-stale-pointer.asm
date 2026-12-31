; SPDX-License-Identifier: GPL-3.0-or-later
; Original tiny fixture for Commodore Studio V4B sprite_mux_check risk tests.
; Enables one sprite, then writes the VIC screen-base registers $d018/$dd00 at
; raster line 100 each frame after the write trace watchpoints are armed.
; No third-party code or assets.

* = $0801
        .word $080c
        .word 10
        .byte $9e
        .text " 2064"
        .byte 0
        .word 0
        .word 0

main
        sei
        lda #$3f
        sta $dd02
        lda #$03
        sta $dd00

        ldx #62
        lda #$ff
fill_block
        sta $2000,x
        dex
        bpl fill_block

        lda #$80
        sta $07f8
        lda #100
        sta $d000
        sta $d001
        lda #$01
        sta $d015

loop
wait_100
        lda $d012
        cmp #100
        bne wait_100
        lda #$15
        sta $d018
        lda #$03
        sta $dd00
        jmp loop
