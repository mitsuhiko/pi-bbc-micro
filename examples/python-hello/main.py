# Scrolls a name, then counts presses of button A.
from microbit import *

NAME = "Hello"

display.scroll(NAME)
print("ready")

presses = 0
while True:
    if button_a.was_pressed():
        presses += 1
        display.show(presses % 10)
        print("A pressed", presses)
    if button_b.was_pressed():
        display.show(Image.HAPPY)
        print("B pressed")
    sleep(20)
