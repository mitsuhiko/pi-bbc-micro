// Shows a heart, then counts presses of button A.
#![no_std]
#![no_main]

use cortex_m_rt::entry;
use embedded_hal::digital::InputPin;
use microbit::{Board, display::blocking::Display, hal::Timer};
use panic_rtt_target as _;
use rtt_target::{rprintln, rtt_init_print};

const HEART: [[u8; 5]; 5] = [
    [0, 1, 0, 1, 0],
    [1, 1, 1, 1, 1],
    [1, 1, 1, 1, 1],
    [0, 1, 1, 1, 0],
    [0, 0, 1, 0, 0],
];

#[entry]
fn main() -> ! {
    rtt_init_print!();
    let mut board = Board::take().unwrap();
    let mut timer = Timer::new(board.TIMER0);
    let mut display = Display::new(board.display_pins);
    rprintln!("ready");

    let mut presses = 0;
    let mut was_down = false;
    loop {
        display.show(&mut timer, HEART, 20);
        let down = board.buttons.button_a.is_low().unwrap();
        if down && !was_down {
            presses += 1;
            rprintln!("A pressed {}", presses);
        }
        was_down = down;
    }
}
